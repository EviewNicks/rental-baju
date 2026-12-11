/**
 * PickupService - TSK-22
 * Service layer for pickup operations business logic
 * Following TDD approach and established kasir patterns
 */

import { Prisma, PrismaClient } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'
import { PickupItemRequest } from '../lib/validation/kasirSchema'
import { TransaksiWithDetails, TransaksiService } from './transaksiService'
import { PickupValidator, ValidationContext } from '../lib/validation/pickupValidation'
import { createInventoryService } from './inventoryService' // ✅ TASK 5: Added for stock deduction
import { PairingErrorHandler } from '../lib/errors/pairingErrorHandler' // ✅ TASK 4: Enhanced error handling
import { PairingDisplayFormatter } from '../lib/utils/pairingDisplayFormatter' // ✅ TASK 5: UI display formatting
import { parseKondisiAwalEnhanced } from '../lib/utils/kondisiAwalParser'

export interface PickupValidationResult {
  valid: boolean
  errors: string[]
  warnings?: string[]
}

export interface PickupProcessResult {
  success: boolean
  transaction: TransaksiWithDetails
  message: string
  error?: string
  timingsMs?: Record<string, number>
}

export class PickupService {
  private transaksiService: TransaksiService

  constructor(
    private prisma: PrismaClient,
    private userId: string,
    transaksiService: TransaksiService,
  ) {
    this.transaksiService = transaksiService
  }

  /**
   * Validate pickup request using provided transaction data (no re-fetch)
   * ✅ PERFORMANCE: Eliminates redundant database query
   * ✅ TASK 1.5 Phase 1: Quick Wins
   */
  async validatePickupRequestWithData(
    transaction: TransaksiWithDetails,
    items: PickupItemRequest[],
    catatan?: string,
  ): Promise<PickupValidationResult> {
    try {
      // ✅ Use provided transaction data (no database fetch)

      // Validate remaining quantities to prevent over-pickup
      const quantityErrors: string[] = []

      for (const pickupItem of items) {
        const transactionItem = transaction.items.find((ti) => ti.id === pickupItem.id)

        if (!transactionItem) {
          quantityErrors.push(`Item dengan ID ${pickupItem.id} tidak ditemukan dalam transaksi`)
          continue
        }

        // Calculate remaining quantity
        const remainingQuantity = transactionItem.jumlah - transactionItem.jumlahDiambil

        // Validate pickup doesn't exceed remaining quantity
        if (pickupItem.jumlahDiambil > remainingQuantity) {
          quantityErrors.push(
            `Jumlah pickup untuk ${transactionItem.produk.name} melebihi sisa yang tersedia. ` +
              `Tersedia: ${remainingQuantity}, Diminta: ${pickupItem.jumlahDiambil}`,
          )
        }

        // Validate pickup quantity is positive
        if (pickupItem.jumlahDiambil <= 0) {
          quantityErrors.push(
            `Jumlah pickup untuk ${transactionItem.produk.name} harus lebih dari 0`,
          )
        }
      }

      // Return early if quantity validation fails
      if (quantityErrors.length > 0) {
        return {
          valid: false,
          errors: quantityErrors,
        }
      }

      // Prepare validation context
      const context: ValidationContext = {
        transactionStatus: transaction.status,
        transactionCode: transaction.kode,
        items: transaction.items.map((item) => ({
          id: item.id,
          transaksiId: transaction.id, // Use transaction ID since item doesn't have it
          produkId: item.produkId,
          jumlah: item.jumlah,
          hargaSewa: item.hargaSewa,
          durasi: item.durasi,
          subtotal: item.subtotal,
          kondisiAwal: item.kondisiAwal ?? null, // Handle undefined -> null
          statusKembali: item.statusKembali,
          jumlahDiambil: item.jumlahDiambil,
          totalReturnPenalty: item.totalReturnPenalty ?? new Decimal(0), // Provide default
          conditionCount: 1, // Default value since not available in TransaksiWithDetails
          migratedFromSingleMode: false, // Default value since not available in TransaksiWithDetails
          produk: {
            id: item.produk.id,
            name: item.produk.name,
            code: item.produk.code,
          },
        })),
      }

      // Run comprehensive validation using business rules
      const validationResult = PickupValidator.validatePickupRequest(context, items, catatan)

      // Transform to service interface format
      return {
        valid: validationResult.valid,
        errors: validationResult.errors.map((e) => e.message),
        warnings:
          validationResult.warnings.length > 0
            ? validationResult.warnings.map((w) => w.message)
            : undefined,
      }
    } catch (error) {
      console.error('Pickup validation failed:', {
        error: error instanceof Error ? error.message : 'Unknown error',
        transactionCode: transaction.kode,
        itemCount: items.length,
        userId: this.userId,
        timestamp: new Date().toISOString(),
      })

      return {
        valid: false,
        errors: ['Terjadi kesalahan saat validasi pickup'],
      }
    }
  }

  /**
   * Validate pickup request against comprehensive business rules
   * ✅ TASK 11: Enhanced with quantity validation to prevent over-pickup
   * @deprecated Use validatePickupRequestWithData() for better performance
   */
  async validatePickupRequest(
    transactionId: string,
    items: PickupItemRequest[],
    catatan?: string,
  ): Promise<PickupValidationResult> {
    try {
      // 1. Check if transaction exists and get current state
      const transaction = await this.prisma.transaksi.findUnique({
        where: { id: transactionId },
        include: {
          items: {
            include: {
              produk: {
                select: { id: true, name: true, code: true },
              },
            },
          },
        },
      })

      if (!transaction) {
        return {
          valid: false,
          errors: ['Transaksi tidak ditemukan'],
        }
      }

      // 2. ✅ TASK 11: Validate remaining quantities to prevent over-pickup
      const quantityErrors: string[] = []

      for (const pickupItem of items) {
        const transactionItem = transaction.items.find((ti) => ti.id === pickupItem.id)

        if (!transactionItem) {
          quantityErrors.push(`Item dengan ID ${pickupItem.id} tidak ditemukan dalam transaksi`)
          continue
        }

        // Calculate remaining quantity
        const remainingQuantity = transactionItem.jumlah - transactionItem.jumlahDiambil

        // Validate pickup doesn't exceed remaining quantity
        if (pickupItem.jumlahDiambil > remainingQuantity) {
          quantityErrors.push(
            `Jumlah pickup untuk ${transactionItem.produk.name} melebihi sisa yang tersedia. ` +
              `Tersedia: ${remainingQuantity}, Diminta: ${pickupItem.jumlahDiambil}`,
          )
        }

        // Validate pickup quantity is positive
        if (pickupItem.jumlahDiambil <= 0) {
          quantityErrors.push(
            `Jumlah pickup untuk ${transactionItem.produk.name} harus lebih dari 0`,
          )
        }
      }

      // Return early if quantity validation fails
      if (quantityErrors.length > 0) {
        return {
          valid: false,
          errors: quantityErrors,
        }
      }

      // 3. Prepare validation context
      const context: ValidationContext = {
        transactionStatus: transaction.status,
        transactionCode: transaction.kode,
        items: transaction.items.map((item) => ({
          id: item.id,
          transaksiId: transaction.id, // Use transaction ID since item doesn't have it
          produkId: item.produkId,
          jumlah: item.jumlah,
          hargaSewa: item.hargaSewa,
          durasi: item.durasi,
          subtotal: item.subtotal,
          kondisiAwal: item.kondisiAwal ?? null, // Handle undefined -> null
          statusKembali: item.statusKembali,
          jumlahDiambil: item.jumlahDiambil,
          totalReturnPenalty: item.totalReturnPenalty ?? new Decimal(0), // Provide default
          conditionCount: 1, // Default value since not available in TransaksiWithDetails
          migratedFromSingleMode: false, // Default value since not available in TransaksiWithDetails
          produk: {
            id: item.produk.id,
            name: item.produk.name,
            code: item.produk.code,
          },
        })),
      }

      // 4. Run comprehensive validation using business rules
      const validationResult = PickupValidator.validatePickupRequest(context, items, catatan)

      // 5. Transform to service interface format
      return {
        valid: validationResult.valid,
        errors: validationResult.errors.map((e) => e.message),
        warnings:
          validationResult.warnings.length > 0
            ? validationResult.warnings.map((w) => w.message)
            : undefined,
      }
    } catch (error) {
      // Log validation error with context for debugging
      console.error('Pickup validation failed:', {
        error: error instanceof Error ? error.message : 'Unknown error',
        transactionId,
        itemCount: items.length,
        userId: this.userId,
        timestamp: new Date().toISOString(),
      })

      // Return specific error message based on error type
      let errorMessage = 'Terjadi kesalahan saat validasi pickup'

      if (error instanceof Error) {
        // Check for common database errors
        if (error.message.includes('connection') || error.message.includes('timeout')) {
          errorMessage = 'Database connection error saat validasi pickup'
        } else if (error.message.includes('not found')) {
          errorMessage = 'Transaksi tidak ditemukan'
        } else {
          errorMessage = `Validasi error: ${error.message}`
        }
      }

      return {
        valid: false,
        errors: [errorMessage],
      }
    }
  }

  /**
   * Process pickup operation with atomic database transaction
   * ✅ M1: Parallel item updates + aggregated batch stock deduction (cuts 12.5s → ~1.5-2.5s)
   * ✅ M2: Computes post-increment jumlahDiambil so Transaksi.status always updates to 'diambil'
   * ✅ S1: Deducts linkedSarung stock strictly according to linkedSarung.quantity (supports non-1:1 ratios)
   */
  async processPickup(
    transactionId: string,
    items: PickupItemRequest[],
    catatan?: string,
    correlationId?: string,
    options?: { skipRevalidation?: boolean },
  ): Promise<PickupProcessResult> {
    const processStartedAt = Date.now()
    const auditId = correlationId || `pickup-svc-${transactionId.slice(0, 8)}-${processStartedAt}`
    const timingsMs: Record<string, number> = {}
    const totalQuantity = items.reduce((sum, item) => sum + item.jumlahDiambil, 0)
    const TX_TIMEOUT_MS = 15000

    // ✅ M3: Structured server audit log — process initiation
    console.info('[PICKUP-AUDIT][SERVER] service_process_start', {
      correlationId: auditId,
      transactionId,
      itemCount: items.length,
      totalQuantity,
      hasCatatan: Boolean(catatan),
      skipRevalidation: Boolean(options?.skipRevalidation),
      userId: this.userId,
      txTimeoutConfigMs: TX_TIMEOUT_MS,
      timestamp: new Date().toISOString(),
    })

    try {
      // 1. Validate pickup request only if caller did not already validate (eliminates redundant 1.2s DB fetch)
      if (!options?.skipRevalidation) {
        const tValStart = Date.now()
        const validation = await this.validatePickupRequest(transactionId, items, catatan)
        timingsMs.serviceRevalidateMs = Date.now() - tValStart

        console.info('[PICKUP-AUDIT][SERVER] service_revalidate_done', {
          correlationId: auditId,
          transactionId,
          durationMs: timingsMs.serviceRevalidateMs,
          valid: validation.valid,
          errors: validation.errors,
          warnings: validation.warnings,
        })

        if (!validation.valid) {
          timingsMs.serviceTotalMs = Date.now() - processStartedAt
          return {
            success: false,
            transaction: {} as TransaksiWithDetails,
            message: 'Validasi pickup gagal',
            error: validation.errors.join(', '),
            timingsMs,
          }
        }
      } else {
        timingsMs.serviceRevalidateMs = 0
      }

      // 2. Process pickup in atomic transaction (M1: parallelized + batch-aggregated)
      const tTxStart = Date.now()
      console.info('[PICKUP-AUDIT][SERVER] tx_begin', {
        correlationId: auditId,
        transactionId,
        timeoutMs: TX_TIMEOUT_MS,
        itemCount: items.length,
      })

      const txSnapshot = await this.prisma.$transaction(
        async (tx) => {
          const tFetchStart = Date.now()
          // ✅ M1 + M3: Fetch items & transaction header (including response fields to eliminate 2.1s postTxFetch!)
          const [allTransactionItems, transaction] = await Promise.all([
            tx.transaksiItem.findMany({
              where: { transaksiId: transactionId },
              include: {
                produk: {
                  select: { id: true, name: true, code: true, imageUrl: true },
                },
              },
            }),
            tx.transaksi.findUnique({
              where: { id: transactionId },
              include: {
                kasir: {
                  select: { id: true, nama: true },
                },
              },
            }),
          ])
          timingsMs.txFetchItemsAndTxMs = Date.now() - tFetchStart

          console.info('[PICKUP-AUDIT][SERVER] tx_fetch_done', {
            correlationId: auditId,
            transactionId,
            durationMs: timingsMs.txFetchItemsAndTxMs,
            elapsedSinceTxStartMs: Date.now() - tTxStart,
            dbItemCount: allTransactionItems.length,
            dbStatus: transaction?.status,
          })

          // Build lookup map & validate remaining quantities (concurrent pickup prevention)
          const itemById = new Map(allTransactionItems.map((ti) => [ti.id, ti]))
          const pickedNowByItemId = new Map<string, number>()

          for (const pickupItem of items) {
            const currentItem = itemById.get(pickupItem.id)

            if (!currentItem) {
              throw new Error(`Item dengan ID ${pickupItem.id} tidak ditemukan`)
            }

            const remainingQuantity = currentItem.jumlah - currentItem.jumlahDiambil
            if (pickupItem.jumlahDiambil > remainingQuantity) {
              throw new Error(
                `Jumlah pickup untuk ${currentItem.produk.name} melebihi sisa yang tersedia. ` +
                  `Tersedia: ${remainingQuantity}, Diminta: ${pickupItem.jumlahDiambil}. ` +
                  `Item mungkin telah diambil oleh proses lain. Silakan refresh dan coba lagi.`,
              )
            }

            pickedNowByItemId.set(
              pickupItem.id,
              (pickedNowByItemId.get(pickupItem.id) || 0) + pickupItem.jumlahDiambil,
            )
          }

          // ✅ M1: Aggregate stock deductions per unique ProductSize ID (S1: respects linkedSarung.quantity)
          const stockDeductionsBySizeId = new Map<string, number>()
          const addStockDeduction = (sizeId: string, qty: number) => {
            if (!sizeId || qty <= 0) return
            stockDeductionsBySizeId.set(sizeId, (stockDeductionsBySizeId.get(sizeId) || 0) + qty)
          }

          for (const pickupItem of items) {
            const transactionItem = itemById.get(pickupItem.id)
            if (!transactionItem) continue

            const kondisiData = parseKondisiAwalEnhanced(transactionItem.kondisiAwal)
            if (!kondisiData?.productSizeId || kondisiData.isPairedSarung) {
              continue
            }

            // Deduct main item stock
            addStockDeduction(kondisiData.productSizeId, pickupItem.jumlahDiambil)

            // ✅ S1: Deduct linkedSarung stock capped accurately to linkedSarung.quantity
            const linkedSarungSizeId = kondisiData.linkedSarung?.productSizeId
            if (linkedSarungSizeId) {
              const linkedTotalQty =
                typeof kondisiData.linkedSarung?.quantity === 'number' &&
                kondisiData.linkedSarung.quantity >= 0
                  ? kondisiData.linkedSarung.quantity
                  : transactionItem.jumlah
              const prevSarungDeducted = Math.min(transactionItem.jumlahDiambil, linkedTotalQty)
              const targetSarungDeducted = Math.min(
                transactionItem.jumlahDiambil + pickupItem.jumlahDiambil,
                linkedTotalQty,
              )
              const sarungDeductNow = Math.max(0, targetSarungDeducted - prevSarungDeducted)

              if (sarungDeductNow !== pickupItem.jumlahDiambil) {
                console.info('[PICKUP-AUDIT][SERVER] pairing_ratio_adjusted_stock', {
                  correlationId: auditId,
                  itemId: pickupItem.id,
                  productName: transactionItem.produk.name,
                  jasPickupQty: pickupItem.jumlahDiambil,
                  linkedSarungTotalQty: linkedTotalQty,
                  sarungDeductNow,
                })
              }

              addStockDeduction(linkedSarungSizeId, sarungDeductNow)
            }
          }

          // ✅ M3: Bulk SQL update for transaksi_item (1 query) + Bulk SQL update for product_sizes (1 query)
          // Replaces 21 sequential round-trips (~5s) with just 2 SQL queries (~400-600ms)!
          const tItemUpdateStart = Date.now()
          if (typeof tx.$executeRaw === 'function') {
            const itemValues = Prisma.join(
              items.map((it) => Prisma.sql`(${it.id}::text, ${it.jumlahDiambil}::integer)`),
            )
            await tx.$executeRaw(
              Prisma.sql`
                UPDATE "transaksi_item" AS ti
                SET "jumlahDiambil" = ti."jumlahDiambil" + v.qty
                FROM (VALUES ${itemValues}) AS v(id, qty)
                WHERE ti."id" = v.id
              `,
            )
          } else {
            await Promise.all(
              items.map((pickupItem) =>
                tx.transaksiItem.update({
                  where: { id: pickupItem.id },
                  data: {
                    jumlahDiambil: {
                      increment: pickupItem.jumlahDiambil,
                    },
                  },
                }),
              ),
            )
          }
          timingsMs.txUpdateItemsLoopMs = Date.now() - tItemUpdateStart

          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const txInventoryService = createInventoryService(tx as any)
          const stockBatchResult = await txInventoryService.deductStockBatch(
            stockDeductionsBySizeId,
            console,
          )
          timingsMs.txStockLoopMs = stockBatchResult.durationMs

          console.info('[PICKUP-AUDIT][SERVER] tx_bulk_updates_done', {
            correlationId: auditId,
            transactionId,
            updatedItemsCount: items.length,
            updatedUniqueSizesCount: stockBatchResult.updatedSizeCount,
            totalUnitsDeducted: stockBatchResult.totalUnitsDeducted,
            txUpdateItemsMs: timingsMs.txUpdateItemsLoopMs,
            txStockBatchMs: timingsMs.txStockLoopMs,
            elapsedSinceTxStartMs: Date.now() - tTxStart,
          })

          // Build activity log data
          const itemsDescription = PairingDisplayFormatter.generatePickupDescription(
            items.map((item) => {
              const transactionItem = itemById.get(item.id)
              return {
                jasName: transactionItem?.produk?.name || 'Unknown Product',
                kondisiAwal: transactionItem?.kondisiAwal || null,
                quantity: item.jumlahDiambil,
              }
            }),
          )

          const activityData = {
            items: items.map((item) => {
              const transactionItem = itemById.get(item.id)
              return {
                itemId: item.id,
                jumlahDiambil: item.jumlahDiambil,
                productName: transactionItem?.produk?.name,
                productCode: transactionItem?.produk?.code,
                kondisiAwal: transactionItem?.kondisiAwal,
              }
            }),
            processedBy: this.userId,
            processedByName: transaction?.kasir?.nama,
            timestamp: new Date().toISOString(),
            ...(catatan && { catatan }),
          }

          // ✅ M2 FIX: Evaluate status using POST-INCREMENT jumlahDiambil (never stale pre-update array!)
          const pickupableItems = allTransactionItems
            .filter((item) => {
              const parsed = parseKondisiAwalEnhanced(item.kondisiAwal)
              return !parsed.isPairedSarung
            })
            .map((item) => ({
              ...item,
              effectiveJumlahDiambil: item.jumlahDiambil + (pickedNowByItemId.get(item.id) || 0),
            }))

          const hasAnyPickup = pickupableItems.some((item) => item.effectiveJumlahDiambil > 0)
          const allItemsPickedUp = pickupableItems.every(
            (item) => item.effectiveJumlahDiambil >= item.jumlah,
          )
          const shouldUpdateStatusToDiambil = hasAnyPickup && transaction?.status !== 'diambil'
          const finalStatus = shouldUpdateStatusToDiambil ? 'diambil' : transaction?.status || 'active'

          console.info('[PICKUP-AUDIT][SERVER] tx_status_evaluation', {
            correlationId: auditId,
            transactionId,
            totalItems: allTransactionItems.length,
            pickupableItems: pickupableItems.length,
            pairedSarungItems: allTransactionItems.length - pickupableItems.length,
            hasAnyPickup,
            allItemsPickedUp,
            previousStatus: transaction?.status,
            willUpdateStatusToDiambil: shouldUpdateStatusToDiambil,
            elapsedSinceTxStartMs: Date.now() - tTxStart,
          })

          // ✅ M1: Create activity log and update status
          const tFinalizeStart = Date.now()
          await Promise.all([
            tx.aktivitasTransaksi.create({
              data: {
                transaksiId: transactionId,
                tipe: 'diambil',
                deskripsi: catatan
                  ? `Pickup: ${itemsDescription} - ${catatan}`
                  : `Pickup: ${itemsDescription}`,
                data: activityData,
                createdBy: this.userId,
              },
            }),
            shouldUpdateStatusToDiambil
              ? tx.transaksi.update({
                  where: { id: transactionId },
                  data: { status: 'diambil' },
                })
              : Promise.resolve(null),
          ])
          timingsMs.txActivityAndStatusMs = Date.now() - tFinalizeStart

          // ✅ M3: Return updated snapshot directly from in-TX state (eliminates heavy 2.1s postTxFetch!)
          const updatedItemsSnapshot = allTransactionItems.map((item) => ({
            ...item,
            jumlahDiambil: item.jumlahDiambil + (pickedNowByItemId.get(item.id) || 0),
          }))

          return {
            transaction,
            finalStatus,
            updatedItemsSnapshot,
          }
        },
        {
          timeout: TX_TIMEOUT_MS,
        },
      )
      timingsMs.txTotalMs = Date.now() - tTxStart

      console.info('[PICKUP-AUDIT][SERVER] tx_committed', {
        correlationId: auditId,
        transactionId,
        txTotalMs: timingsMs.txTotalMs,
        timingsMs,
      })

      // ✅ M3: Build lightweight updated transaction without redundant 2.1s multi-join DB query
      // (Frontend React Query immediately refetches full GET /api/kasir/transaksi/[kode] onSuccess)
      timingsMs.postTxFetchMs = 0
      const baseTx = txSnapshot.transaction
      if (!baseTx) {
        throw new Error('Failed to build updated transaction details after pickup')
      }

      const result = {
        ...baseTx,
        status: txSnapshot.finalStatus,
        updatedAt: new Date(),
        items: txSnapshot.updatedItemsSnapshot,
        pembayaran: [],
        aktivitas: [],
      } as unknown as TransaksiWithDetails

      timingsMs.serviceTotalMs = Date.now() - processStartedAt

      // 3. Generate success message
      const totalItems = items.reduce((sum, item) => sum + item.jumlahDiambil, 0)
      const message = `Berhasil memproses pickup ${totalItems} item dari transaksi ${result.kode}`

      console.info('[PICKUP-AUDIT][SERVER] service_process_success', {
        correlationId: auditId,
        transactionId: result.id,
        transactionCode: result.kode,
        finalDbStatus: result.status,
        totalItems,
        userId: this.userId,
        timingsMs,
        timestamp: new Date().toISOString(),
      })

      return {
        success: true,
        transaction: result,
        message,
        timingsMs,
      }
    } catch (error) {
      timingsMs.serviceFailedAfterMs = Date.now() - processStartedAt
      const prismaCode =
        error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
          ? error.code
          : undefined
      const prismaMeta =
        error && typeof error === 'object' && 'meta' in error ? error.meta : undefined

      console.error('[PICKUP-AUDIT][SERVER] service_process_error', {
        correlationId: auditId,
        transactionId,
        itemCount: items.length,
        totalQuantity,
        prismaCode,
        prismaMeta,
        errorName: error instanceof Error ? error.name : typeof error,
        rawErrorMessage: error instanceof Error ? error.message : String(error),
        timingsMs,
        timestamp: new Date().toISOString(),
      })

      // ✅ TASK 4: Enhanced error handling with pairing context
      const errorContext = PairingErrorHandler.createPairingErrorContext(
        error,
        transactionId,
        items,
      )
      PairingErrorHandler.logErrorWithContext(error, errorContext)

      // Generate contextual error message, preserving Prisma code & diagnostic metadata on thrown Error
      const contextualMessage = PairingErrorHandler.generateContextualErrorMessage(error, errorContext)
      const rawMessage = error instanceof Error ? error.message : String(error)
      const enrichedError = new Error(
        prismaCode ? `[${prismaCode}] ${contextualMessage} (${rawMessage})` : `${contextualMessage} (${rawMessage})`,
      ) as Error & { prismaCode?: string; timingsMs?: Record<string, number>; rawMessage?: string }
      enrichedError.prismaCode = prismaCode
      enrichedError.timingsMs = timingsMs
      enrichedError.rawMessage = rawMessage

      throw enrichedError
    }
  }

  /**
   * @deprecated This method is no longer used. Status update is now handled
   * within processPickup() transaction to avoid nested transaction issues.
   * Keeping for backward compatibility but logs deprecation warning.
   */
  async updateTransactionPickupStatus(transactionId: string): Promise<void> {
    // Log deprecation warning
    console.warn('[DEPRECATED] updateTransactionPickupStatus called. This method is deprecated.', {
      transactionId,
      userId: this.userId,
      timestamp: new Date().toISOString(),
      reason: 'Status update moved to processPickup() transaction to avoid nested transactions',
    })
    try {
      const transaction = await this.prisma.transaksi.findUnique({
        where: { id: transactionId },
        include: {
          items: true,
        },
      })

      if (!transaction) {
        throw new Error('Transaksi tidak ditemukan')
      }

      // Calculate pickup completion statistics with pairing awareness
      // Filter out paired sarung items since they are not picked up separately
      const pickupableItems = transaction.items.filter((item) => {
        // Parse kondisiAwal to check if this is a paired sarung
        try {
          if (
            item.kondisiAwal &&
            typeof item.kondisiAwal === 'string' &&
            item.kondisiAwal.startsWith('{')
          ) {
            const kondisiData = JSON.parse(item.kondisiAwal)
            // Skip paired sarung items - they follow their parent jas
            if (kondisiData.isPairedSarung === true) {
              return false
            }
          }
        } catch (error) {
          // If parsing fails, treat as pickupable item (legacy format)
          console.error('Error parsing kondisiAwal for pickupable item check:', error)
        }
        return true
      })

      const pickupStats = pickupableItems.reduce(
        (stats, item) => {
          const isFullyPickedUp = item.jumlahDiambil >= item.jumlah
          const isPartiallyPickedUp = item.jumlahDiambil > 0 && item.jumlahDiambil < item.jumlah

          return {
            totalItems: stats.totalItems + 1,
            fullyPickedUp: stats.fullyPickedUp + (isFullyPickedUp ? 1 : 0),
            partiallyPickedUp: stats.partiallyPickedUp + (isPartiallyPickedUp ? 1 : 0),
            notPickedUp: stats.notPickedUp + (item.jumlahDiambil === 0 ? 1 : 0),
          }
        },
        {
          totalItems: 0,
          fullyPickedUp: 0,
          partiallyPickedUp: 0,
          notPickedUp: 0,
        },
      )

      // Log pickup status for monitoring (pairing-aware)
      await this.prisma.aktivitasTransaksi.create({
        data: {
          transaksiId: transactionId,
          tipe: 'status_pickup',
          deskripsi: `Status pickup (pairing-aware): ${pickupStats.fullyPickedUp} lengkap, ${pickupStats.partiallyPickedUp} sebagian, ${pickupStats.notPickedUp} belum dari ${pickupStats.totalItems} item pickupable`,
          data: {
            pickupStats,
            totalItemsInDatabase: transaction.items.length,
            pickupableItems: pickupStats.totalItems,
            pairedSarungItems: transaction.items.length - pickupStats.totalItems,
            pairingAware: true,
            calculatedBy: this.userId,
            timestamp: new Date().toISOString(),
          },
          createdBy: this.userId,
        },
      })

      // Update transaction status to 'diambil' if ANY items are picked up (not all)
      // ✅ FIXED: Changed from requiring all items to requiring any items
      const hasAnyPickup = pickupableItems.some(item => item.jumlahDiambil > 0)
      
      if (hasAnyPickup) {
        await this.transaksiService.updateTransaksiStatus(transactionId, { status: 'diambil' })
      }
    } catch (error) {
      // Log error for monitoring but don't throw as this is secondary operation
      console.error('Failed to update transaction pickup status:', {
        transactionId,
        error: error instanceof Error ? error.message : 'Unknown error',
        userId: this.userId,
        timestamp: new Date().toISOString(),
      })
      // This is a non-critical operation, so we don't throw to avoid affecting main pickup flow
    }
  }

  /**
   * Get pickup summary for a transaction
   */
  async getPickupSummary(transactionId: string): Promise<{
    totalItems: number
    totalQuantity: number
    pickedUpQuantity: number
    remainingQuantity: number
    pickupPercentage: number
    items: Array<{
      id: string
      productName: string
      productCode: string
      totalQuantity: number
      pickedUpQuantity: number
      remainingQuantity: number
      isFullyPickedUp: boolean
    }>
  } | null> {
    try {
      const transaction = await this.prisma.transaksi.findUnique({
        where: { id: transactionId },
        include: {
          items: {
            include: {
              produk: {
                select: { id: true, name: true, code: true },
              },
            },
          },
        },
      })

      if (!transaction) {
        return null
      }

      const items = transaction.items.map((item) => ({
        id: item.id,
        productName: item.produk.name,
        productCode: item.produk.code,
        totalQuantity: item.jumlah,
        pickedUpQuantity: item.jumlahDiambil,
        remainingQuantity: item.jumlah - item.jumlahDiambil,
        isFullyPickedUp: item.jumlahDiambil >= item.jumlah,
      }))

      const totalQuantity = transaction.items.reduce((sum, item) => sum + item.jumlah, 0)
      const pickedUpQuantity = transaction.items.reduce((sum, item) => sum + item.jumlahDiambil, 0)
      const remainingQuantity = totalQuantity - pickedUpQuantity
      const pickupPercentage =
        totalQuantity > 0 ? Math.round((pickedUpQuantity / totalQuantity) * 100) : 0

      return {
        totalItems: transaction.items.length,
        totalQuantity,
        pickedUpQuantity,
        remainingQuantity,
        pickupPercentage,
        items,
      }
    } catch (error) {
      // Log error for debugging but return null as expected by interface
      console.error('Failed to get pickup summary:', {
        transactionId,
        error: error instanceof Error ? error.message : 'Unknown error',
        userId: this.userId,
        timestamp: new Date().toISOString(),
      })
      return null
    }
  }
}

/**
 * Factory function to create PickupService instance
 */
export const createPickupService = (
  prisma: PrismaClient,
  userId: string,
  transaksiService: TransaksiService,
): PickupService => {
  return new PickupService(prisma, userId, transaksiService)
}
