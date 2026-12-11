'use client'

import { useState, useEffect, useCallback, useRef } from 'react'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import {
  CheckCircle,
  Package,
  AlertCircle,
  Minus,
  Plus,
  Loader2,
  Copy,
  Check,
  ChevronDown,
  ChevronRight,
} from 'lucide-react'
import {
  usePickupProcess,
  usePickupValidation,
  getFriendlyPickupError,
} from '../../hooks/usePickupProcess'
import type { PickupItemRequest, PickupAuditDetails } from '../../hooks/usePickupProcess'
import { KasirApiError } from '../../api'
import type { TransactionDetail } from '../../types'
import { PairingErrorHandler } from '../../lib/errors/pairingErrorHandler'
import { PairingDisplayFormatter } from '../../lib/utils/pairingDisplayFormatter'

interface PickupModalProps {
  isOpen: boolean
  onClose: () => void
  transaction: TransactionDetail
}

interface PickupItemState extends PickupItemRequest {
  productName: string
  totalQuantity: number
  alreadyPickedUp: number
  remainingQuantity: number
  maxPickup: number
  kondisiAwal?: string | null // Add kondisiAwal for pairing info
}

function extractDiagnosticInfo(error: unknown): {
  code: string
  httpStatus?: number
  correlationId?: string
  durationMs?: number
  prismaCode?: string
  rawMessage: string
  timingsMs?: Record<string, number>
  rawResponsePreview?: string
} {
  if (error instanceof KasirApiError) {
    const details = (error.details || {}) as Partial<PickupAuditDetails>
    return {
      code: error.code,
      httpStatus: details.httpStatus,
      correlationId: details.correlationId,
      durationMs: details.durationMs,
      prismaCode: details.prismaCode,
      rawMessage: details.rawErrorMessage || error.message,
      timingsMs: details.timingsMs,
      rawResponsePreview: details.rawResponsePreview,
    }
  }

  return {
    code: error instanceof Error ? error.name : 'UNKNOWN_ERROR',
    rawMessage: error instanceof Error ? error.message : String(error),
  }
}

function getErrorActionButtons(
  error: unknown,
  onRetry: () => void,
  onRefresh: () => void,
  onCancel: () => void,
) {
  const shouldFail = PairingErrorHandler.shouldFailPickup(
    error instanceof Error ? error : new Error(String(error)),
  )

  const buttons = [
    <Button
      key="retry"
      size="sm"
      variant="outline"
      onClick={onRetry}
      className="text-red-700 border-red-300 hover:bg-red-100"
    >
      <Package className="h-3 w-3 mr-1" />
      Coba Lagi
    </Button>,
  ]

  // Add refresh button for recoverable errors
  if (!shouldFail) {
    buttons.push(
      <Button
        key="refresh"
        size="sm"
        variant="outline"
        onClick={onRefresh}
        className="text-orange-700 border-orange-300 hover:bg-orange-100"
      >
        Refresh Halaman
      </Button>,
    )
  }

  buttons.push(
    <Button
      key="cancel"
      size="sm"
      variant="ghost"
      onClick={onCancel}
      className="text-gray-600 hover:bg-gray-100"
    >
      Batal
    </Button>,
  )

  return buttons
}

export function PickupModal({ isOpen, onClose, transaction }: PickupModalProps) {
  const [pickupItems, setPickupItems] = useState<PickupItemState[]>([])
  const [showSuccess, setShowSuccess] = useState(false)
  const [showConfirmation, setShowConfirmation] = useState(false)
  const [pickupNote, setPickupNote] = useState('')
  const [isSyncingCache, setIsSyncingCache] = useState(false)
  const [validationErrors, setValidationErrors] = useState<string[]>([])
  const [copiedErrorLog, setCopiedErrorLog] = useState(false)
  const [showTechDetails, setShowTechDetails] = useState(false)
  const [lastSuccessSummary, setLastSuccessSummary] = useState<{
    totalQuantity: number
    description: string
    completedAt: string
    note: string
  } | null>(null)

  // ✅ S1 + M2: Anti-double-click guard & one-shot success timer guard (eliminates infinite onClose loop!)
  const isSubmittingRef = useRef(false)
  const hasHandledSuccessRef = useRef(false)

  const {
    mutate: processPickup,
    isPending,
    error,
    isSuccess,
    data,
    reset,
  } = usePickupProcess(transaction.transactionCode)

  const { validatePickupItems } = usePickupValidation()

  // Define close handler before using it in useEffect
  const handleClose = useCallback(() => {
    // Don't close if still syncing cache
    if (isSyncingCache) {
      return
    }

    isSubmittingRef.current = false
    hasHandledSuccessRef.current = false
    setShowSuccess(false)
    setShowConfirmation(false)
    setPickupItems([])
    setPickupNote('') // Reset note when modal closes (RPK-48)
    setIsSyncingCache(false)
    setValidationErrors([])
    setCopiedErrorLog(false)
    setShowTechDetails(false)
    setLastSuccessSummary(null)
    // ✅ M2 FIX: Reset mutation state when modal closes so isSuccess never re-triggers infinite onClose loop!
    reset()
    onClose()
  }, [isSyncingCache, onClose, reset])

  // ✅ M1 FIX: Always clear syncing overlay & double-click lock when an error occurs
  useEffect(() => {
    if (error && !isPending) {
      isSubmittingRef.current = false
      setIsSyncingCache(false)
    }
  }, [error, isPending])

  // ✅ M2 FIX: Guarded one-shot success handler — only fires when modal is actually open & once per pickup
  useEffect(() => {
    if (!isOpen || !isSuccess || isPending || hasHandledSuccessRef.current) {
      return
    }

    hasHandledSuccessRef.current = true
    isSubmittingRef.current = false
    setIsSyncingCache(false)
    setShowSuccess(true)

    const closeTimer = setTimeout(() => {
      handleClose()
    }, 3500)

    return () => clearTimeout(closeTimer)
  }, [isOpen, isSuccess, isPending, handleClose])

  // Initialize pickup items from transaction data with pairing information
  useEffect(() => {
    let isEffectActive = true // Prevent state updates if component unmounts

    if (isOpen && transaction.products && isEffectActive) {
      // Transform transaction products to pickup items using real TransaksiItem IDs
      const items: PickupItemState[] = transaction.products.map((product) => {
        const totalQuantity = product.quantity
        // Use actual pickup data from API response
        const alreadyPickedUp = product.jumlahDiambil || 0
        const remainingQuantity = totalQuantity - alreadyPickedUp

        return {
          id: product.id, // Use actual TransaksiItem.id for pickup operations
          jumlahDiambil: 0,
          productName: product.product.name,
          totalQuantity,
          alreadyPickedUp,
          remainingQuantity,
          maxPickup: remainingQuantity,
          kondisiAwal: product.kondisiAwal || null, // Include kondisiAwal for pairing info
        }
      })

      if (isEffectActive) {
        setPickupItems(items)
        setValidationErrors([])

        // ✅ M3: Client audit log — modal opened with full item snapshot
        const pairedSarungCount = items.filter((it) => {
          try {
            return Boolean(it.kondisiAwal && JSON.parse(it.kondisiAwal).isPairedSarung)
          } catch {
            return false
          }
        }).length

        console.info('[PICKUP-AUDIT][CLIENT] modal_opened', {
          transactionCode: transaction.transactionCode,
          transactionStatus: transaction.status,
          totalRows: items.length,
          pairedSarungRows: pairedSarungCount,
          totalRemainingQty: items.reduce((sum, it) => sum + it.remainingQuantity, 0),
          itemsSummary: items.map((it) => ({
            id: it.id,
            name: it.productName,
            total: it.totalQuantity,
            picked: it.alreadyPickedUp,
            remaining: it.remainingQuantity,
          })),
          timestamp: new Date().toISOString(),
        })
      }
    }

    // Cleanup function for React Strict Mode
    return () => {
      isEffectActive = false
    }
  }, [isOpen, transaction])

  const handleQuantityChange = (itemId: string, newQuantity: number) => {
    setPickupItems((items) =>
      items.map((item) =>
        item.id === itemId
          ? { ...item, jumlahDiambil: Math.max(0, Math.min(newQuantity, item.maxPickup)) }
          : item,
      ),
    )
  }

  const incrementQuantity = (itemId: string) => {
    const item = pickupItems.find((i) => i.id === itemId)
    if (item && item.jumlahDiambil < item.maxPickup) {
      handleQuantityChange(itemId, item.jumlahDiambil + 1)
    }
  }

  const decrementQuantity = (itemId: string) => {
    const item = pickupItems.find((i) => i.id === itemId)
    if (item && item.jumlahDiambil > 0) {
      handleQuantityChange(itemId, item.jumlahDiambil - 1)
    }
  }

  const handleSelectAll = () => {
    setValidationErrors([])
    setPickupItems((items) => {
      const next = items.map((item) => ({ ...item, jumlahDiambil: item.maxPickup }))
      console.info('[PICKUP-AUDIT][CLIENT] select_all_clicked', {
        transactionCode: transaction.transactionCode,
        selectedRowCount: next.filter((i) => i.jumlahDiambil > 0).length,
        totalSelectedQty: next.reduce((sum, i) => sum + i.jumlahDiambil, 0),
        timestamp: new Date().toISOString(),
      })
      return next
    })
  }

  const handleClearAll = () => {
    setValidationErrors([])
    setPickupItems((items) => items.map((item) => ({ ...item, jumlahDiambil: 0 })))
  }

  const getSelectedItems = () => {
    return pickupItems.filter((item) => item.jumlahDiambil > 0)
  }

  const getTotalSelectedQuantity = () => {
    return pickupItems.reduce((total, item) => total + item.jumlahDiambil, 0)
  }

  const validateAndProceed = () => {
    const selectedItems = getSelectedItems()

    // Mock transaction items for validation - this should come from API
    const mockTransactionItems = pickupItems.map((item) => ({
      id: item.id,
      jumlah: item.totalQuantity,
      jumlahDiambil: item.alreadyPickedUp,
      produk: { name: item.productName },
    }))

    const validation = validatePickupItems(selectedItems, mockTransactionItems)

    console.info('[PICKUP-AUDIT][CLIENT] frontend_validation', {
      transactionCode: transaction.transactionCode,
      selectedRowCount: selectedItems.length,
      totalSelectedQty: getTotalSelectedQuantity(),
      valid: validation.valid,
      errors: validation.errors,
      timestamp: new Date().toISOString(),
    })

    if (!validation.valid) {
      // ✅ M1 FIX: Surface frontend validation errors in UI (never silent)
      setValidationErrors(validation.errors)
      console.error('[PICKUP-AUDIT][CLIENT] frontend_validation_blocked', {
        transactionCode: transaction.transactionCode,
        errors: validation.errors,
      })
      return
    }

    setValidationErrors([])
    reset()
    setShowConfirmation(true)
  }

  const handleConfirmPickup = () => {
    // ✅ S1: Prevent rapid double-click duplicate submissions
    if (isSubmittingRef.current || isPending || isSyncingCache) {
      return
    }

    const selectedItems = getSelectedItems()
    if (selectedItems.length === 0) {
      return
    }

    const totalQty = selectedItems.reduce((sum, i) => sum + i.jumlahDiambil, 0)
    const trimmedNote = pickupNote.trim()
    const payload = {
      items: selectedItems.map((item) => ({
        id: item.id,
        jumlahDiambil: item.jumlahDiambil,
      })),
      catatan: trimmedNote || undefined, // Include note if not empty (RPK-48)
    }

    // ✅ M2 FIX: Capture success summary snapshot BEFORE refetch resets pickupItems to 0
    setLastSuccessSummary({
      totalQuantity: totalQty,
      description: PairingDisplayFormatter.generatePickupDescription(
        selectedItems.map((item) => ({
          jasName: item.productName,
          kondisiAwal: item.kondisiAwal || null,
          quantity: item.jumlahDiambil,
        })),
      ),
      completedAt: new Date().toLocaleString('id-ID'),
      note: trimmedNote,
    })

    console.info('[PICKUP-AUDIT][CLIENT] confirm_pickup_clicked', {
      transactionCode: transaction.transactionCode,
      itemCount: payload.items.length,
      totalQuantity: totalQty,
      hasCatatan: Boolean(payload.catatan),
      timestamp: new Date().toISOString(),
    })

    isSubmittingRef.current = true
    hasHandledSuccessRef.current = false
    setCopiedErrorLog(false)
    setShowTechDetails(false)
    setIsSyncingCache(true)

    processPickup(payload, {
      onError: () => {
        isSubmittingRef.current = false
        setIsSyncingCache(false)
      },
      onSettled: () => {
        isSubmittingRef.current = false
      },
    })
  }

  // ✅ M1: Non-IT friendly error banner + collapsible technical details for Admin/IT
  const renderErrorBanner = () => {
    if (!error) return null
    const friendly = getFriendlyPickupError(error)
    const diag = extractDiagnosticInfo(error)
    const diagnosticPayload = JSON.stringify(
      {
        transactionCode: transaction.transactionCode,
        transactionStatus: transaction.status,
        selectedItemsCount: getSelectedItems().length,
        totalSelectedQty: getTotalSelectedQuantity(),
        ...diag,
        timestamp: new Date().toISOString(),
      },
      null,
      2,
    )

    const handleCopyDiagnostic = async () => {
      try {
        await navigator.clipboard.writeText(diagnosticPayload)
        setCopiedErrorLog(true)
        setTimeout(() => setCopiedErrorLog(false), 2500)
      } catch (copyErr) {
        console.warn('[PICKUP-AUDIT][CLIENT] copy_diagnostic_failed', copyErr)
      }
    }

    return (
      <div className="bg-red-50 border border-red-300 rounded-lg p-4 mb-4">
        <div className="flex items-start gap-3">
          <AlertCircle className="h-5 w-5 text-red-600 mt-0.5 flex-shrink-0" />
          <div className="flex-1 min-w-0">
            {/* Non-IT Primary Message: What happened + Data safety + Action hint */}
            <div className="font-semibold text-red-900 mb-1">{friendly.title}</div>
            <div className="text-sm text-red-800 mb-1.5 break-words">{friendly.message}</div>
            <div className="text-xs text-red-700 bg-red-100/70 rounded px-2.5 py-1.5 mb-3">
              <span className="font-semibold">Langkah selanjutnya:</span> {friendly.actionHint}
            </div>

            {/* Primary Action Buttons */}
            <div className="flex flex-wrap gap-2 mb-2.5">
              {getErrorActionButtons(
                error,
                () => reset(),
                () => window.location.reload(),
                () => {
                  reset()
                  setShowConfirmation(false)
                },
              )}
              <Button
                key="copy-diag"
                size="sm"
                variant="outline"
                onClick={handleCopyDiagnostic}
                className="text-gray-700 border-gray-300 hover:bg-gray-100"
              >
                {copiedErrorLog ? (
                  <>
                    <Check className="h-3 w-3 mr-1 text-green-600" />
                    Laporan Tersalin
                  </>
                ) : (
                  <>
                    <Copy className="h-3 w-3 mr-1" />
                    Salin Laporan Error
                  </>
                )}
              </Button>
            </div>

            {/* Collapsible Technical Details (hidden by default for Non-IT clarity) */}
            <button
              type="button"
              onClick={() => setShowTechDetails((prev) => !prev)}
              className="inline-flex items-center gap-1 text-xs text-red-700 hover:text-red-900 underline-offset-2 hover:underline"
            >
              {showTechDetails ? (
                <ChevronDown className="h-3.5 w-3.5" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5" />
              )}
              <span>Lihat Detail Teknis (untuk Admin/IT)</span>
            </button>

            {showTechDetails && (
              <div className="mt-2 bg-white/90 border border-red-200 rounded p-2.5 text-xs text-red-900 font-mono space-y-1 overflow-x-auto">
                <div>
                  <span className="font-semibold">Code:</span> {diag.code}
                  {diag.httpStatus ? ` (HTTP ${diag.httpStatus})` : ''}
                  {diag.prismaCode ? ` • Prisma: ${diag.prismaCode}` : ''}
                </div>
                {diag.correlationId && (
                  <div>
                    <span className="font-semibold">Correlation ID:</span> {diag.correlationId}
                  </div>
                )}
                {typeof diag.durationMs === 'number' && (
                  <div>
                    <span className="font-semibold">Durasi:</span> {diag.durationMs}ms
                  </div>
                )}
                {diag.timingsMs && (
                  <div className="break-all">
                    <span className="font-semibold">Timings (ms):</span>{' '}
                    {JSON.stringify(diag.timingsMs)}
                  </div>
                )}
                <div className="break-words text-red-700">
                  <span className="font-semibold">Detail:</span> {diag.rawMessage}
                </div>
                {diag.rawResponsePreview && (
                  <div className="break-all text-red-700">
                    <span className="font-semibold">Response Preview:</span>{' '}
                    {diag.rawResponsePreview}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    )
  }

  // Loading overlay component
  const LoadingOverlay = () => (
    <div className="absolute inset-0 bg-white/90 backdrop-blur-sm flex items-center justify-center z-50 rounded-lg">
      <div className="flex flex-col items-center space-y-3">
        <Loader2 className="h-8 w-8 text-blue-600 animate-spin" />
        <p className="text-sm text-gray-600 font-medium">Memperbarui data...</p>
        <p className="text-xs text-gray-500">Mohon tunggu sebentar</p>
      </div>
    </div>
  )

  // Success state (M2: uses captured lastSuccessSummary so Total Item never drops to 0 after refetch!)
  if (isOpen && (showSuccess || (isSuccess && data))) {
    const displayedTotalQty = lastSuccessSummary?.totalQuantity ?? getTotalSelectedQuantity()
    const displayedNote = lastSuccessSummary?.note ?? pickupNote.trim()
    const displayedTime = lastSuccessSummary?.completedAt ?? new Date().toLocaleString('id-ID')

    return (
      <Dialog open={isOpen} onOpenChange={isSyncingCache ? undefined : handleClose}>
        <DialogContent className="sm:max-w-md">
          {/* Loading overlay during cache synchronization */}
          {isSyncingCache && <LoadingOverlay />}

          <div className="text-center py-6">
            <CheckCircle className="h-16 w-16 text-green-500 mx-auto mb-4" />
            <h3 className="text-lg font-semibold text-gray-900 mb-2">Pickup Berhasil!</h3>
            <p className="text-sm text-gray-600 mb-4">
              {data?.message || lastSuccessSummary?.description || 'Pengambilan barang berhasil dicatat.'}
            </p>

            {/* Cache sync status indicator */}
            {isSyncingCache && (
              <div className="mb-4 p-3 bg-blue-50 border border-blue-200 rounded-lg">
                <div className="flex items-center justify-center space-x-2 text-blue-700">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span className="text-sm font-medium">Menyinkronkan data...</span>
                </div>
              </div>
            )}
            <div className="bg-green-50 border border-green-200 rounded-lg p-3">
              <div className="text-sm">
                <div className="flex justify-between">
                  <span className="text-gray-600">Transaksi:</span>
                  <span className="font-medium">{transaction.transactionCode}</span>
                </div>
                <div className="flex justify-between mt-1">
                  <span className="text-gray-600">Total Item:</span>
                  <span className="font-medium">{displayedTotalQty} item</span>
                </div>
                <div className="flex justify-between mt-1">
                  <span className="text-gray-600">Waktu:</span>
                  <span className="font-medium">{displayedTime}</span>
                </div>
                {displayedNote && (
                  <div className="mt-2 pt-2 border-t border-green-300">
                    <div className="text-sm text-gray-600 mb-1">Catatan:</div>
                    <div className="text-sm font-medium text-gray-800 bg-green-25 p-2 rounded">
                      {displayedNote}
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* Close button with disabled state during sync */}
            <div className="mt-6">
              <Button
                onClick={handleClose}
                disabled={isSyncingCache}
                className="w-full"
                variant={isSyncingCache ? 'outline' : 'default'}
              >
                {isSyncingCache ? (
                  <div className="flex items-center space-x-2">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    <span>Menyinkronkan Data...</span>
                  </div>
                ) : (
                  'Tutup'
                )}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    )
  }

  // Confirmation state
  if (showConfirmation) {
    const selectedItems = getSelectedItems()

    return (
      <Dialog open={isOpen} onOpenChange={() => !isPending && setShowConfirmation(false)}>
        <DialogContent className="sm:max-w-md max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Package className="h-5 w-5 text-orange-600" />
              Konfirmasi Pickup
            </DialogTitle>
            <DialogDescription>Pastikan data pickup sudah benar sebelum diproses</DialogDescription>
          </DialogHeader>

          <div className="py-4">
            {/* ✅ M1 FIX: Display API/network/timeout error right on the Confirmation screen */}
            {renderErrorBanner()}

            <div className="bg-orange-50 border border-orange-200 rounded-lg p-4 mb-4">
              <h4 className="font-medium text-orange-900 mb-3">Detail Pickup</h4>
              <div className="space-y-2 text-sm">
                <div className="flex justify-between">
                  <span className="text-orange-700">Transaksi:</span>
                  <span className="font-medium">{transaction.transactionCode}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-orange-700">Total Item:</span>
                  <span className="font-medium">{getTotalSelectedQuantity()} item</span>
                </div>
              </div>
            </div>

            <div className="space-y-2 mb-4">
              <h5 className="font-medium text-gray-900">Item yang akan diambil:</h5>
              {selectedItems.map((item) => {
                const displayInfo = PairingDisplayFormatter.formatItemDisplayName(
                  item.productName,
                  item.kondisiAwal || null,
                )
                return (
                  <div
                    key={item.id}
                    className="flex justify-between items-center py-2 px-3 bg-gray-50 rounded"
                  >
                    <div className="flex items-center gap-2">
                      <span className="text-sm">{displayInfo.displayName}</span>
                      {displayInfo.isPaired && (
                        <span className="inline-flex items-center px-2 py-1 rounded-full text-xs font-medium bg-green-100 text-green-800">
                          Paket
                        </span>
                      )}
                    </div>
                    <span className="text-sm font-medium">{item.jumlahDiambil} pcs</span>
                  </div>
                )
              })}
            </div>

            {/* Pickup Note Input - RPK-48 */}
            <div className="space-y-2 mb-4">
              <Label htmlFor="pickup-note" className="text-sm font-medium text-gray-900">
                Catatan Pickup (opsional)
              </Label>
              <Textarea
                id="pickup-note"
                placeholder="Tambahkan catatan pickup jika diperlukan..."
                value={pickupNote}
                onChange={(e) => setPickupNote(e.target.value)}
                maxLength={1000}
                rows={3}
                className="resize-none"
              />
              <div className="text-xs text-gray-500 text-right">
                {pickupNote.length}/1000 karakter
              </div>
            </div>

            <div className="flex gap-3">
              <Button
                variant="outline"
                onClick={() => setShowConfirmation(false)}
                className="flex-1"
              >
                Kembali
              </Button>
              <Button
                onClick={handleConfirmPickup}
                disabled={isPending || isSyncingCache}
                className="flex-1 bg-green-600 hover:bg-green-700 disabled:opacity-50"
              >
                {isPending || isSyncingCache ? 'Memproses...' : 'Konfirmasi Pickup'}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    )
  }

  // Main pickup selection state
  return (
    <Dialog open={isOpen} onOpenChange={isPending || isSyncingCache ? undefined : handleClose}>
      <DialogContent className="sm:max-w-2xl max-h-[80vh] overflow-y-auto">
        {/* Loading overlay during processing */}
        {(isPending || isSyncingCache) && <LoadingOverlay />}

        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Package className="h-5 w-5 text-blue-600" />
            Proses Pengambilan Item
          </DialogTitle>
          <DialogDescription>
            Transaksi: <span className="font-medium">{transaction.transactionCode}</span> • Pilih
            item dan jumlah yang akan diambil pelanggan
          </DialogDescription>
        </DialogHeader>

        <div className="py-4">
          {/* Summary */}
          <div className="bg-blue-50 border border-blue-200 rounded-lg p-4 mb-6">
            <div className="flex justify-between items-center mb-3">
              <h4 className="font-medium text-blue-900">Ringkasan Pickup</h4>
              <div className="flex gap-2">
                <Button size="sm" variant="outline" onClick={handleClearAll}>
                  Clear All
                </Button>
                <Button size="sm" variant="outline" onClick={handleSelectAll}>
                  Select All
                </Button>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-4 text-sm">
              <div className="flex justify-between">
                <span className="text-blue-700">Total Item:</span>
                <span className="font-medium">{pickupItems.length} produk</span>
              </div>
              <div className="flex justify-between">
                <span className="text-blue-700">Dipilih:</span>
                <span className="font-medium">{getTotalSelectedQuantity()} pcs</span>
              </div>
            </div>
          </div>

          {/* Frontend Validation Errors (never silent) */}
          {validationErrors.length > 0 && (
            <div className="bg-amber-50 border border-amber-300 rounded-lg p-4 mb-4">
              <div className="flex items-start gap-3">
                <AlertCircle className="h-5 w-5 text-amber-600 mt-0.5 flex-shrink-0" />
                <div className="flex-1">
                  <div className="font-semibold text-amber-900 mb-1">Validasi Pickup Gagal</div>
                  <ul className="list-disc list-inside text-sm text-amber-800 space-y-1">
                    {validationErrors.map((errMsg, idx) => (
                      <li key={idx}>{errMsg}</li>
                    ))}
                  </ul>
                </div>
              </div>
            </div>
          )}

          {/* Enhanced Error Display with Pairing & Diagnostic Context */}
          {renderErrorBanner()}

          {/* Item Selection List with Pairing Display */}
          <div className="space-y-3 mb-6">
            <h5 className="font-medium text-gray-900">Pilih Item untuk Pickup</h5>
            {pickupItems.map((item) => {
              const modalInfo = PairingDisplayFormatter.formatPairingInfoForModal(
                item.productName,
                item.kondisiAwal || null,
              )

              return (
                <div key={item.id} className="border border-gray-200 rounded-lg p-4">
                  <div className="flex items-start justify-between mb-3">
                    <div className="flex-1">
                      <div className="flex items-center gap-2 mb-1">
                        <h6 className="font-medium text-gray-900">{modalInfo.title}</h6>
                        {modalInfo.badge && (
                          <span
                            className={`inline-flex items-center px-2 py-1 rounded-full text-xs font-medium ${
                              modalInfo.badge.variant === 'success'
                                ? 'bg-green-100 text-green-800'
                                : modalInfo.badge.variant === 'info'
                                  ? 'bg-blue-100 text-blue-800'
                                  : 'bg-yellow-100 text-yellow-800'
                            }`}
                          >
                            {modalInfo.badge.text}
                          </span>
                        )}
                      </div>
                      {modalInfo.subtitle && (
                        <div className="text-xs text-green-600 mb-2">{modalInfo.subtitle}</div>
                      )}
                      <div className="text-sm text-gray-600">
                        Total: {item.totalQuantity} pcs • Sudah diambil: {item.alreadyPickedUp} pcs
                        • Sisa: {item.remainingQuantity} pcs
                      </div>
                    </div>
                  </div>

                  {item.remainingQuantity > 0 ? (
                    <div className="flex items-center gap-3">
                      <Label htmlFor={`quantity-${item.id}`} className="text-sm font-medium">
                        Jumlah pickup:
                      </Label>
                      <div className="flex items-center gap-2">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => decrementQuantity(item.id)}
                          disabled={item.jumlahDiambil <= 0}
                          className="h-8 w-8 p-0"
                        >
                          <Minus className="h-3 w-3" />
                        </Button>
                        <Input
                          id={`quantity-${item.id}`}
                          type="number"
                          min={0}
                          max={item.maxPickup}
                          value={item.jumlahDiambil}
                          onChange={(e) =>
                            handleQuantityChange(item.id, parseInt(e.target.value) || 0)
                          }
                          className="w-20 text-center"
                        />
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => incrementQuantity(item.id)}
                          disabled={item.jumlahDiambil >= item.maxPickup}
                          className="h-8 w-8 p-0"
                        >
                          <Plus className="h-3 w-3" />
                        </Button>
                      </div>
                      <span className="text-sm text-gray-500">dari {item.maxPickup} tersedia</span>
                    </div>
                  ) : (
                    <div className="text-sm text-gray-500 italic">Semua item sudah diambil</div>
                  )}
                </div>
              )
            })}
          </div>

          {/* S3: Inline helper for Non-IT cashier when no item selected yet */}
          {getTotalSelectedQuantity() === 0 && pickupItems.some((i) => i.remainingQuantity > 0) && (
            <p className="text-xs text-gray-500 text-center mb-3">
              Pilih minimal 1 barang (atau klik <span className="font-medium">Select All</span>)
              untuk melanjutkan pengambilan.
            </p>
          )}

          {/* Action Buttons */}
          <div className="flex gap-3">
            <Button variant="outline" onClick={handleClose} disabled={isPending} className="flex-1">
              Batal
            </Button>
            <Button
              onClick={validateAndProceed}
              disabled={getTotalSelectedQuantity() === 0 || isPending}
              className="flex-1 bg-green-600 hover:bg-green-700 disabled:opacity-50"
            >
              {isPending ? (
                <div className="flex items-center gap-2">
                  <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin"></div>
                  <span>Memproses...</span>
                </div>
              ) : (
                PairingDisplayFormatter.generatePickupButtonText(
                  getSelectedItems().map((item) => ({
                    jasName: item.productName,
                    kondisiAwal: item.kondisiAwal || null,
                    quantity: item.jumlahDiambil,
                  })),
                )
              )}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
