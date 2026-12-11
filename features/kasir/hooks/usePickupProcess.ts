'use client'

import { useMutation, useQueryClient, QueryClient } from '@tanstack/react-query'
import { queryKeys } from '@/lib/react-query'
import { KasirApiError } from '../api'

/**
 * Pickup request interface matching API contract
 */
export interface PickupItemRequest {
  id: string // TransaksiItem.id
  jumlahDiambil: number // Quantity to pick up
}

export interface PickupRequest {
  items: PickupItemRequest[]
  catatan?: string // Optional pickup note (RPK-48)
}

export interface PickupResponse {
  success: boolean
  message: string
  correlationId?: string
  timingsMs?: Record<string, number>
  data: {
    transaction: {
      id: string
      kode: string
      // ... full transaction data as per API response
    }
  }
}

export interface PickupAuditDetails extends Record<string, unknown> {
  correlationId: string
  httpStatus?: number
  contentType?: string | null
  durationMs: number
  serverCorrelationId?: string | null
  timingsMs?: Record<string, number>
  prismaCode?: string
  rawErrorMessage?: string
  rawResponsePreview?: string
  details?: unknown
}

function createClientCorrelationId(transactionCode: string): string {
  return `pickup-${transactionCode}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

/**
 * Helper function to wait for cache update completion
 */
async function waitForCacheUpdate(
  queryClient: QueryClient,
  queryKey: readonly string[],
  timeout: number = 5000
): Promise<void> {
  return new Promise((resolve) => {
    const startTime = Date.now()

    const checkCache = () => {
      try {
        const queryState = queryClient.getQueryState(queryKey)

        // Check if query is successfully fetched and not invalid
        if (
          queryState?.status === 'success' &&
          queryState?.isInvalidated === false &&
          queryState?.fetchStatus === 'idle'
        ) {
          resolve()
          return
        }

        // Check timeout
        if (Date.now() - startTime > timeout) {
          console.warn('Cache update timeout, proceeding anyway')
          resolve() // Resolve on timeout to avoid blocking UI
          return
        }

        // Continue checking
        setTimeout(checkCache, 100)
      } catch (error) {
        console.error('Error checking cache state:', error)
        resolve() // Resolve on error to avoid blocking UI
      }
    }

    checkCache()
  })
}

export interface FriendlyPickupError {
  title: string
  message: string
  actionHint: string
}

const CLIENT_REQUEST_TIMEOUT_MS = 25000

/**
 * Process pickup API call with full client-side audit logging, AbortController timeout (S1),
 * and safe non-JSON handling (M2 + M3 + S3)
 */
async function processPickup(
  transactionCode: string,
  data: PickupRequest,
): Promise<PickupResponse> {
  const correlationId = createClientCorrelationId(transactionCode)
  const startedAt = Date.now()
  const totalQuantity = data.items.reduce((sum, item) => sum + item.jumlahDiambil, 0)

  console.info('[PICKUP-AUDIT][CLIENT] request_start', {
    correlationId,
    transactionCode,
    endpoint: `/api/kasir/transaksi/${transactionCode}/ambil`,
    method: 'PATCH',
    itemCount: data.items.length,
    totalQuantity,
    hasCatatan: Boolean(data.catatan),
    clientTimeoutMs: CLIENT_REQUEST_TIMEOUT_MS,
    items: data.items,
    timestamp: new Date().toISOString(),
  })

  const controller = new AbortController()
  const timeoutHandle = setTimeout(() => controller.abort(), CLIENT_REQUEST_TIMEOUT_MS)

  let response: Response
  try {
    response = await fetch(`/api/kasir/transaksi/${transactionCode}/ambil`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'x-pickup-correlation-id': correlationId,
      },
      body: JSON.stringify(data),
      signal: controller.signal,
    })
  } catch (networkError) {
    clearTimeout(timeoutHandle)
    const durationMs = Date.now() - startedAt
    const isAbort =
      (networkError instanceof DOMException && networkError.name === 'AbortError') ||
      (networkError instanceof Error && networkError.name === 'AbortError')
    const rawMsg = networkError instanceof Error ? networkError.message : String(networkError)

    console.error(
      isAbort ? '[PICKUP-AUDIT][CLIENT] client_timeout' : '[PICKUP-AUDIT][CLIENT] network_error',
      {
        correlationId,
        transactionCode,
        durationMs,
        error: rawMsg,
        timestamp: new Date().toISOString(),
      },
    )

    if (isAbort) {
      throw new KasirApiError(
        'CLIENT_TIMEOUT',
        `Permintaan melebihi batas waktu (${Math.round(CLIENT_REQUEST_TIMEOUT_MS / 1000)} detik).`,
        {
          correlationId,
          durationMs,
          rawErrorMessage: rawMsg,
        } satisfies PickupAuditDetails,
      )
    }

    throw new KasirApiError(
      'NETWORK_ERROR',
      `Koneksi ke server gagal (${rawMsg}). Periksa jaringan atau status server.`,
      {
        correlationId,
        durationMs,
        rawErrorMessage: rawMsg,
      } satisfies PickupAuditDetails,
    )
  } finally {
    clearTimeout(timeoutHandle)
  }

  const durationMs = Date.now() - startedAt
  const contentType = response.headers.get('content-type')
  const serverCorrelationId = response.headers.get('x-pickup-correlation-id') || correlationId
  const rawText = await response.text()

  // Safe JSON parse: handles Netlify 502/504 HTML gateway timeouts without throwing SyntaxError
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let result: any = null
  let jsonParseError: string | null = null
  try {
    result = rawText ? JSON.parse(rawText) : {}
  } catch (parseErr) {
    jsonParseError = parseErr instanceof Error ? parseErr.message : String(parseErr)
  }

  console.info('[PICKUP-AUDIT][CLIENT] response_received', {
    correlationId: serverCorrelationId,
    transactionCode,
    httpStatus: response.status,
    ok: response.ok,
    contentType,
    durationMs,
    jsonParseFailed: Boolean(jsonParseError),
    serverTimingsMs: result?.timingsMs,
    timestamp: new Date().toISOString(),
  })

  if (jsonParseError) {
    const rawPreview = rawText.slice(0, 300)
    const isTimeoutStatus = response.status === 504 || response.status === 408
    const errorCode = isTimeoutStatus ? 'GATEWAY_TIMEOUT' : 'NON_JSON_RESPONSE'
    const errorMessage = isTimeoutStatus
      ? `Server timeout (HTTP ${response.status}) setelah ${(durationMs / 1000).toFixed(1)} detik. Proses terlalu lama sehingga dibatalkan server.`
      : `Respons server tidak berformat JSON (HTTP ${response.status}).`

    console.error('[PICKUP-AUDIT][CLIENT] non_json_response_error', {
      correlationId: serverCorrelationId,
      transactionCode,
      httpStatus: response.status,
      contentType,
      durationMs,
      jsonParseError,
      rawResponsePreview: rawPreview,
      timestamp: new Date().toISOString(),
    })

    throw new KasirApiError(errorCode, errorMessage, {
      correlationId: serverCorrelationId,
      serverCorrelationId,
      httpStatus: response.status,
      contentType,
      durationMs,
      rawErrorMessage: jsonParseError,
      rawResponsePreview: rawPreview,
    } satisfies PickupAuditDetails)
  }

  if (!response.ok) {
    const error = result?.error || {
      code: `HTTP_${response.status}`,
      message: result?.message || `Gagal memproses pickup (HTTP ${response.status})`,
    }

    const auditDetails: PickupAuditDetails = {
      correlationId: result?.correlationId || serverCorrelationId,
      serverCorrelationId,
      httpStatus: response.status,
      contentType,
      durationMs,
      timingsMs: result?.timingsMs,
      prismaCode: error.prismaCode,
      rawErrorMessage: error.message,
      details: error.details,
    }

    console.error('[PICKUP-AUDIT][CLIENT] api_error', {
      transactionCode,
      errorCode: error.code,
      errorMessage: error.message,
      ...auditDetails,
      timestamp: new Date().toISOString(),
    })

    throw new KasirApiError(error.code, error.message, auditDetails)
  }

  console.info('[PICKUP-AUDIT][CLIENT] request_success', {
    correlationId: result?.correlationId || serverCorrelationId,
    transactionCode,
    durationMs,
    timingsMs: result?.timingsMs,
    message: result?.message,
    timestamp: new Date().toISOString(),
  })

  return result
}

/**
 * Custom hook for processing pickup operations
 * Follows TanStack Query patterns with proper error handling
 */
export function usePickupProcess(transactionCode: string) {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: (data: PickupRequest) => processPickup(transactionCode, data),

    onMutate: async () => {
      // Pickup mutation starting

      // Cancel any outgoing refetches for transaction detail
      await queryClient.cancelQueries({
        queryKey: queryKeys.kasir.transaksi.detail(transactionCode),
      })

      // Snapshot the current transaction data for rollback
      const previousTransaction = queryClient.getQueryData(
        queryKeys.kasir.transaksi.detail(transactionCode),
      )

      // Optimistically update the pickup quantities
      // This would require more complex logic to update the cached data
      // For now, we'll rely on refetch after success

      // Return context for error rollback
      return { previousTransaction }
    },

    onError: (error, variables, context) => {
      console.error('[PICKUP-AUDIT][CLIENT] mutation_on_error', {
        transactionCode,
        itemCount: variables.items.length,
        errorName: error instanceof Error ? error.name : typeof error,
        errorCode: error instanceof KasirApiError ? error.code : undefined,
        errorMessage: error instanceof Error ? error.message : String(error),
        errorDetails: error instanceof KasirApiError ? error.details : undefined,
        hasRollbackData: !!context?.previousTransaction,
        timestamp: new Date().toISOString(),
      })

      // Roll back to previous state if needed
      if (context?.previousTransaction) {
        queryClient.setQueryData(
          queryKeys.kasir.transaksi.detail(transactionCode),
          context.previousTransaction,
        )
      }
    },

    onSuccess: async () => {
      console.log('🔄 Cache synchronization started for transaction:', transactionCode)
      const startTime = Date.now()

      try {
        // ✅ FIX: Invalidate BOTH base and transformed queries simultaneously
        await Promise.all([
          // Invalidate base query
          queryClient.invalidateQueries({
            queryKey: queryKeys.kasir.transaksi.detail(transactionCode),
            refetchType: 'active',
          }),
          // ✅ CRITICAL: Also invalidate transformed query
          queryClient.invalidateQueries({
            queryKey: [...queryKeys.kasir.transaksi.detail(transactionCode), 'transformed'],
            refetchType: 'active',
          }),
          // Invalidate transaction list
          queryClient.invalidateQueries({
            queryKey: queryKeys.kasir.transaksi.lists(),
            refetchType: 'active',
          }),
        ])

        // Wait for BOTH queries to complete
        await Promise.all([
          waitForCacheUpdate(queryClient, queryKeys.kasir.transaksi.detail(transactionCode)),
          waitForCacheUpdate(queryClient, [...queryKeys.kasir.transaksi.detail(transactionCode), 'transformed']),
        ])

        const duration = Date.now() - startTime
        console.log(`✅ Cache synchronization completed in ${duration}ms for transaction:`, transactionCode)
      } catch (error) {
        console.error('❌ Cache synchronization failed:', {
          transactionCode,
          error: error instanceof Error ? error.message : 'Unknown error',
          duration: Date.now() - startTime,
        })
        // Continue anyway - don't block the UI on cache sync failure
      }
    },

    onSettled: async () => {
      // Always refetch transaction detail after pickup attempt
      try {
        await queryClient.invalidateQueries({
          queryKey: queryKeys.kasir.transaksi.detail(transactionCode),
          refetchType: 'active',
        })
      } catch (error) {
        console.error('❌ Final cache refresh failed:', {
          transactionCode,
          error: error instanceof Error ? error.message : 'Unknown error',
        })
      }
    },

    // Retry configuration for pickup operations
    retry: (failureCount, error) => {
      // Don't retry validation errors or client errors
      if (error instanceof KasirApiError) {
        const retryableCodes = ['NETWORK_ERROR', 'INTERNAL_SERVER_ERROR']
        return retryableCodes.includes(error.code) && failureCount < 2
      }
      return false
    },

    retryDelay: (attemptIndex) => Math.min(1000 * 2 ** attemptIndex, 5000),
  })
}

/**
 * Helper hook for pickup validation
 * Validates pickup request before submission
 */
export function usePickupValidation() {
  return {
    validatePickupItems: (
      items: PickupItemRequest[],
      transactionItems: Array<{
        id: string
        jumlah: number
        jumlahDiambil: number
        produk: { name: string }
      }>,
    ) => {
      const errors: string[] = []

      if (!items.length) {
        errors.push('Minimal satu item harus dipilih untuk pickup')
        return { valid: false, errors }
      }

      for (const pickupItem of items) {
        const transactionItem = transactionItems.find((ti) => ti.id === pickupItem.id)

        if (!transactionItem) {
          errors.push(`Item dengan ID ${pickupItem.id} tidak ditemukan`)
          continue
        }

        const remainingQuantity = transactionItem.jumlah - transactionItem.jumlahDiambil

        if (pickupItem.jumlahDiambil <= 0) {
          errors.push(`Jumlah pickup untuk ${transactionItem.produk.name} harus lebih dari 0`)
        }

        if (pickupItem.jumlahDiambil > remainingQuantity) {
          errors.push(
            `Jumlah pickup untuk ${transactionItem.produk.name} (${pickupItem.jumlahDiambil}) ` +
              `melebihi sisa yang belum diambil (${remainingQuantity})`,
          )
        }
      }

      return {
        valid: errors.length === 0,
        errors,
      }
    },
  }
}

/**
 * Extract specific error message from backend response
 * ✅ TASK 1.5: Enhanced with timeout error handling
 */
function extractSpecificErrorMessage(message: string): string | null {
  // Extract specific error details from backend message
  
  // ✅ TASK 1.5 FIX: Transaction timeout errors
  if (message.includes('memakan waktu terlalu lama') || message.includes('Transaction already closed')) {
    return 'Operasi pickup memakan waktu terlalu lama. Silakan coba lagi.'
  }
  if (message.includes('Database connection error')) {
    return 'Database sedang sibuk. Silakan coba lagi beberapa saat.'
  }
  if (message.includes('Data conflict detected')) {
    return 'Item mungkin telah diambil oleh proses lain. Silakan refresh dan coba lagi.'
  }
  if (message.includes('tidak memiliki izin')) {
    return 'Anda tidak memiliki izin untuk melakukan pickup pada transaksi ini.'
  }
  if (message.includes('Item transaksi tidak ditemukan')) {
    return 'Item tidak ditemukan. Transaksi mungkin telah diubah. Silakan refresh halaman.'
  }
  if (message.includes('constraint') || message.includes('unique')) {
    return 'Terjadi konflik data. Silakan refresh dan coba lagi.'
  }

  return null // Return original message if no specific handling
}

/**
 * ✅ M1: Non-IT friendly error translator for Kasir UI.
 * Always answers: (1) What happened, (2) Data safety status, (3) Concrete next action.
 * Never leaks Prisma stack traces or technical codes in primary copy.
 */
export function getFriendlyPickupError(error: unknown): FriendlyPickupError {
  const code = error instanceof KasirApiError ? error.code : ''
  const details = (error instanceof KasirApiError ? error.details : undefined) as
    | Partial<PickupAuditDetails>
    | undefined
  const httpStatus = details?.httpStatus
  const rawMsg = error instanceof Error ? error.message : String(error || '')
  const lowerMsg = rawMsg.toLowerCase()

  if (
    code === 'TRANSACTION_TIMEOUT' ||
    code === 'GATEWAY_TIMEOUT' ||
    code === 'CLIENT_TIMEOUT' ||
    httpStatus === 504 ||
    httpStatus === 408 ||
    lowerMsg.includes('p2028') ||
    lowerMsg.includes('timeout') ||
    lowerMsg.includes('memakan waktu terlalu lama')
  ) {
    return {
      title: 'Server Sedang Lambat',
      message:
        'Proses pengambilan dibatalkan otomatis karena server terlalu lama merespons. Data transaksi Anda tetap aman dan belum berubah.',
      actionHint:
        'Klik "Coba Lagi", atau pilih sebagian barang terlebih dahulu jika jumlah barang cukup banyak.',
    }
  }

  if (code === 'NETWORK_ERROR' || lowerMsg.includes('failed to fetch') || lowerMsg.includes('network')) {
    return {
      title: 'Koneksi Internet Terputus',
      message: 'Browser tidak dapat terhubung ke server sehingga data belum tersimpan.',
      actionHint: 'Periksa koneksi Wi-Fi / internet Anda, lalu klik "Coba Lagi".',
    }
  }

  if (
    httpStatus === 401 ||
    httpStatus === 403 ||
    code === 'UNAUTHORIZED' ||
    code === 'FORBIDDEN' ||
    lowerMsg.includes('tidak memiliki izin') ||
    lowerMsg.includes('unauthorized')
  ) {
    return {
      title: 'Sesi Login Berakhir atau Akses Ditolak',
      message: 'Sesi login Anda mungkin sudah habis atau akun tidak memiliki izin untuk memproses pickup.',
      actionHint: 'Klik "Refresh Halaman" atau login ulang, lalu coba kembali.',
    }
  }

  if (httpStatus === 429 || code === 'RATE_LIMIT_EXCEEDED' || lowerMsg.includes('rate limit')) {
    return {
      title: 'Terlalu Banyak Percobaan',
      message: 'Permintaan diproses terlalu cepat dalam waktu singkat.',
      actionHint: 'Tunggu 10–30 detik lalu klik "Coba Lagi".',
    }
  }

  if (code === 'TRANSACTION_NOT_FOUND' || code === 'NOT_FOUND' || httpStatus === 404) {
    return {
      title: 'Transaksi Tidak Ditemukan',
      message: 'Data transaksi ini tidak ditemukan di sistem atau sudah dihapus.',
      actionHint: 'Kembali ke daftar transaksi untuk memastikan kode transaksi benar.',
    }
  }

  if (
    code === 'VALIDATION_ERROR' ||
    code === 'PICKUP_ERROR' ||
    lowerMsg.includes('melebihi sisa') ||
    lowerMsg.includes('sudah diambil') ||
    lowerMsg.includes('tidak dapat diproses pickup')
  ) {
    // Strip any technical Prisma stack/bracket prefix if present
    const isCleanIndonesianMessage =
      rawMsg.length > 0 &&
      rawMsg.length <= 220 &&
      !rawMsg.includes('prisma.') &&
      !rawMsg.includes('Invalid `')
    return {
      title: 'Jumlah atau Status Barang Tidak Sesuai',
      message: isCleanIndonesianMessage
        ? rawMsg
        : 'Jumlah yang dipilih melebihi sisa barang yang belum diambil atau status transaksi baru saja berubah.',
      actionHint: 'Klik "Refresh Halaman" untuk memuat data terbaru, lalu periksa kembali jumlah barang.',
    }
  }

  if (httpStatus === 503 || code === 'CONNECTION_ERROR' || lowerMsg.includes('connection pool')) {
    return {
      title: 'Database Sedang Sibuk',
      message: 'Server database sedang padat sehingga proses belum dapat disimpan. Data transaksi Anda tetap aman.',
      actionHint: 'Tunggu beberapa detik lalu klik "Coba Lagi".',
    }
  }

  return {
    title: 'Terjadi Gangguan Sementara',
    message:
      'Sistem mengalami kendala saat memproses pengambilan barang. Data transaksi Anda tetap aman dan belum berubah.',
    actionHint:
      'Klik "Coba Lagi". Jika masalah berulang, klik "Salin Laporan Error" lalu kirimkan ke Admin/IT.',
  }
}

/**
 * Error handling utility for pickup operations
 */
export function getPickupErrorMessage(error: unknown): string {
  if (error instanceof KasirApiError) {
    switch (error.code) {
      case 'TRANSACTION_NOT_FOUND':
        return 'Transaksi tidak ditemukan. Pastikan kode transaksi benar.'
      case 'VALIDATION_ERROR':
        return 'Data pickup tidak valid. Periksa kembali item yang dipilih.'
      case 'PICKUP_PROCESSING_FAILED':
        return extractSpecificErrorMessage(error.message) || 'Gagal memproses pickup. Silakan coba lagi.'
      case 'NETWORK_ERROR':
        return 'Koneksi bermasalah. Silakan cek koneksi internet Anda.'
      case 'CONNECTION_ERROR':
        return 'Database sedang sibuk. Silakan coba lagi beberapa saat.'
      case 'BUSINESS_ERROR':
        return extractSpecificErrorMessage(error.message) || 'Operasi tidak diizinkan. Hubungi administrator.'
      default:
        return extractSpecificErrorMessage(error.message) || 'Terjadi kesalahan saat memproses pickup'
    }
  }

  if (error instanceof Error) {
    const specificMessage = extractSpecificErrorMessage(error.message)
    if (specificMessage) {
      return specificMessage
    }
    return error.message
  }

  return 'Terjadi kesalahan tidak terduga'
}
