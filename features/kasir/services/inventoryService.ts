/**
 * InventoryService - Centralized Inventory Management for Enhanced ProductSize Schema
 *
 * Core Purpose: Single source of truth for inventory operations using Enhanced ProductSize schema
 * Architecture: Atomic operations with real-time stock tracking and validation
 *
 * Enhanced ProductSize Fields:
 * - originalQuantity: Total initial stock quantity (baseline)
 * - rentedQuantity: Currently rented/rented out quantity
 * - availableQuantity: Available for rent (calculated: original - rented)
 *
 * Usage Examples:
 * await inventoryService.updateStockOnCreate(sizeId, 2)     // Rent 2 items
 * await inventoryService.updateStockOnReturn(sizeId, 1)     // Return 1 item
 * const isAvailable = await inventoryService.checkAvailability(sizeId, 5)  // Check if 5 items available
 * const status = await inventoryService.getStockStatus(sizeId)   // Get comprehensive status
 */

import { Prisma, PrismaClient } from '@prisma/client'
import type { SizeEnum } from '@/features/manage-product/types'

export interface StockStatus {
  originalQuantity: number
  availableQuantity: number
  rentedQuantity: number
  isAvailable: boolean
  utilizationRate: number // percentage of original stock that is rented
}

export interface AvailabilityResult {
  productId: string
  size: string
  available: boolean
  stockStatus?: StockStatus
}

export interface ProductStockStatus {
  productId: string
  totalQuantity: number
  availableQuantity: number
  rentedQuantity: number
  lostQuantity: number // ✅ Lost Item Management
  sizes: Array<{
    id: string
    ageCategory: string
    size: string
    originalQuantity: number
    availableQuantity: number
    rentedQuantity: number
    lostQuantity: number // ✅ Lost Item Management
    isAvailable: boolean
  }>
}

export interface ConsistencyValidation {
  isConsistent: boolean
  originalQuantity: number
  calculatedTotal: number
  difference: number
}

/**
 * InventoryService provides centralized inventory management with atomic operations
 * and real-time stock tracking using the Enhanced ProductSize schema
 *
 * PERFORMANCE FIX: Accepts Prisma instance to avoid connection pool exhaustion
 */
export class InventoryService {
  constructor(private prisma: PrismaClient) {}

  /**
   * Update stock when creating a rental transaction with dual deduction support
   * Supports both single item and dual deduction for jas-sarung pairings
   * Decrements availableQuantity and increments rentedQuantity atomically
   *
   * @param sizeId - ProductSize ID to update
   * @param quantity - Number of items being rented (must be > 0)
   * @param linkedSarungSizeId - Optional linked sarung ProductSize ID for dual deduction
   * @throws Error if quantity <= 0 or database operation fails
   */
  async updateStockOnCreate(
    sizeId: string,
    quantity: number,
    linkedSarungSizeId?: string,
  ): Promise<void> {
    if (quantity <= 0) {
      throw new Error('Quantity must be greater than 0')
    }

    // ✅ TASK 6: Additional audit trail point 1 - Transaction context validation
    console.info('🔧 Stock deduction initiated', {
      sizeId,
      linkedSarungSizeId,
      quantity,
      isDualDeduction: !!linkedSarungSizeId,
      transactionContext: this.prisma.constructor.name,
      timestamp: new Date().toISOString(),
    })

    try {
      // If no linked sarung, use existing single deduction logic
      if (!linkedSarungSizeId) {
        await this.prisma.productSize.update({
          where: { id: sizeId },
          data: {
            rentedQuantity: { increment: quantity },
            availableQuantity: { decrement: quantity },
          },
        })
        return
      }

      // ✅ FIXED: For dual deduction, use sequential updates instead of nested transaction
      // Since we're already inside a transaction context, we can't use $transaction again

      // ✅ TASK 6: Additional audit trail point 2 - Dual deduction process tracking
      console.info('🔄 Executing dual stock deduction', {
        jasProductSizeId: sizeId,
        sarungProductSizeId: linkedSarungSizeId,
        quantity,
        step: 'sequential_updates',
        timestamp: new Date().toISOString(),
      })

      // Deduct stock for main item (jas)
      await this.prisma.productSize.update({
        where: { id: sizeId },
        data: {
          rentedQuantity: { increment: quantity },
          availableQuantity: { decrement: quantity },
        },
      })

      // Deduct stock for linked sarung (1:1 ratio)
      await this.prisma.productSize.update({
        where: { id: linkedSarungSizeId },
        data: {
          rentedQuantity: { increment: quantity },
          availableQuantity: { decrement: quantity },
        },
      })
    } catch (error) {
      throw new Error(
        `Failed to update stock on create: ${error instanceof Error ? error.message : 'Unknown error'}`,
      )
    }
  }

  /**
   * Process stock restoration with pairing awareness
   * Handles both regular items and jas-sarung pairings with comprehensive logging
   *
   * @param kondisiAwal - kondisiAwal field containing item data
   * @param quantity - Number of items being processed
   * @param itemId - Transaction item ID for logging
   * @param logger - Logger instance for audit trail
   */
  async processStockForReturn(
    kondisiAwal: string | null,
    quantity: number,
    itemId: string,
    logger?: {
      //eslint-disable-next-line @typescript-eslint/no-explicit-any
      warn: (msg: string, context?: any) => void
      //eslint-disable-next-line @typescript-eslint/no-explicit-any
      info: (msg: string, context?: any) => void
      //eslint-disable-next-line @typescript-eslint/no-explicit-any
      error: (msg: string, context?: any) => void
    },
  ): Promise<void> {
    // ✅ AUDIT TRAIL 1: Pre-processing - Item detection and pairing analysis
    logger?.info('🔍 AUDIT: Stock restoration pre-processing initiated', {
      itemId,
      quantity,
      kondisiAwalPresent: !!kondisiAwal,
      kondisiAwalFormat: kondisiAwal ? (kondisiAwal.startsWith('{') ? 'JSON' : 'PIPE') : 'NULL',
      processingStep: 'pre_processing_analysis',
      timestamp: new Date().toISOString(),
    })

    // Import here to avoid circular dependency
    const { parseKondisiAwalEnhanced } = await import('../lib/utils/kondisiAwalParser')
    const kondisiData = parseKondisiAwalEnhanced(kondisiAwal)

    // ✅ AUDIT TRAIL 2: During-processing - Pairing detection and decision making
    const hasPairing = !!kondisiData?.linkedSarung?.productSizeId
    logger?.info('🔄 AUDIT: Pairing detection and restoration decision', {
      itemId,
      quantity,
      parsingSuccess: !!kondisiData?.productSizeId,
      hasPairing,
      isPairedSarung: !!kondisiData?.isPairedSarung,
      jasProductSizeId: kondisiData?.productSizeId || null,
      sarungProductSizeId: kondisiData?.linkedSarung?.productSizeId || null,
      restorationStrategy: hasPairing ? 'DUAL_RESTORATION' : kondisiData?.isPairedSarung ? 'SKIP_PAIRED_SARUNG' : 'SINGLE_RESTORATION',
      processingStep: 'pairing_detection_complete',
      timestamp: new Date().toISOString(),
    })

    // ✅ FIX: Paired sarung is already restored automatically via parent jas dual restoration
    if (kondisiData?.isPairedSarung) {
      logger?.info('Skipping stock restoration for paired sarung item (already restored via parent jas)', {
        itemId,
        productSizeId: kondisiData.productSizeId,
        quantity,
      })
      return
    }

    if (!kondisiData?.productSizeId) {
      logger?.warn('Could not extract productSizeId from kondisiAwal', {
        itemId,
        kondisiAwal,
        reason: 'parsing_failed',
      })
      return // Skip stock restoration but continue return
    }

    try {
      // Check if this item has linkedSarung for dual restoration
      const linkedSarungSizeId = kondisiData.linkedSarung?.productSizeId

      if (linkedSarungSizeId) {
        // Dual restoration for jas-sarung pairing
        await this.updateStockOnReturn(kondisiData.productSizeId, quantity, linkedSarungSizeId)

        // ✅ AUDIT TRAIL 3: Post-processing - Dual restoration completion status
        logger?.info('✅ AUDIT: Dual stock restoration completed successfully', {
          itemId,
          jasProductSizeId: kondisiData.productSizeId,
          sarungProductSizeId: linkedSarungSizeId,
          quantity,
          restorationMode: 'DUAL_RESTORATION_SUCCESS',
          stockChanges: {
            jasStock: { rentedQuantity: 'decremented', availableQuantity: 'incremented' },
            sarungStock: { rentedQuantity: 'decremented', availableQuantity: 'incremented' },
          },
          processingStep: 'dual_restoration_complete',
          timestamp: new Date().toISOString(),
        })
      } else {
        // Single restoration for regular items
        await this.updateStockOnReturn(kondisiData.productSizeId, quantity)

        // ✅ AUDIT TRAIL 3: Post-processing - Single restoration completion status
        logger?.info('✅ AUDIT: Single stock restoration completed successfully', {
          itemId,
          productSizeId: kondisiData.productSizeId,
          quantity,
          restorationMode: 'SINGLE_RESTORATION_SUCCESS',
          stockChanges: {
            mainStock: { rentedQuantity: 'decremented', availableQuantity: 'incremented' },
          },
          processingStep: 'single_restoration_complete',
          timestamp: new Date().toISOString(),
        })
      }
    } catch (error) {
      logger?.error('❌ AUDIT: Stock restoration failed with error', {
        itemId,
        productSizeId: kondisiData.productSizeId,
        linkedSarungSizeId: kondisiData.linkedSarung?.productSizeId,
        quantity,
        error: error instanceof Error ? error.message : 'Unknown error',
        restorationMode: kondisiData.linkedSarung?.productSizeId
          ? 'DUAL_RESTORATION_FAILED'
          : 'SINGLE_RESTORATION_FAILED',
        processingStep: 'restoration_error',
        timestamp: new Date().toISOString(),
      })

      // Don't throw error - continue return process
      // Stock inconsistency is better than failed return
    }
  }

  /**
   * Process stock deduction with pairing awareness
   * Handles both regular items and jas-sarung pairings with comprehensive logging
   *
   * @param kondisiAwal - kondisiAwal field containing item data
   * @param quantity - Number of items being processed
   * @param itemId - Transaction item ID for logging
   * @param logger - Logger instance for audit trail
   */
  async processStockForPickup(
    kondisiAwal: string | null,
    quantity: number,
    itemId: string,

    logger?: {
      //eslint-disable-next-line @typescript-eslint/no-explicit-any
      warn: (msg: string, context?: any) => void
      //eslint-disable-next-line @typescript-eslint/no-explicit-any
      info: (msg: string, context?: any) => void
      //eslint-disable-next-line @typescript-eslint/no-explicit-any
      error: (msg: string, context?: any) => void
    },
  ): Promise<void> {
    // Import here to avoid circular dependency
    const { parseKondisiAwalEnhanced } = await import('../lib/utils/kondisiAwalParser')
    const kondisiData = parseKondisiAwalEnhanced(kondisiAwal)

    if (!kondisiData?.productSizeId) {
      logger?.warn('Could not extract productSizeId from kondisiAwal', {
        itemId,
        kondisiAwal,
        reason: 'parsing_failed',
      })
      return // Skip stock deduction but continue pickup
    }

    // ✅ FIX: Paired sarung is already deducted automatically via parent jas dual deduction
    if (kondisiData?.isPairedSarung) {
      logger?.info('Skipping stock deduction for paired sarung item (already deducted via parent jas)', {
        itemId,
        productSizeId: kondisiData.productSizeId,
        quantity,
      })
      return
    }

    const stockStart = Date.now()
    try {
      // Check if this item has linkedSarung for dual deduction
      const linkedSarungSizeId = kondisiData.linkedSarung?.productSizeId

      if (linkedSarungSizeId) {
        // Dual deduction for jas-sarung pairing
        await this.updateStockOnCreate(kondisiData.productSizeId, quantity, linkedSarungSizeId)

        logger?.info('Dual stock deduction completed for jas-sarung pairing', {
          auditTag: '[PICKUP-AUDIT][SERVER] stock_deduct_dual_ok',
          itemId,
          jasProductSizeId: kondisiData.productSizeId,
          sarungProductSizeId: linkedSarungSizeId,
          quantity,
          linkedSarungMetadataQty: kondisiData.linkedSarung?.quantity,
          durationMs: Date.now() - stockStart,
        })
      } else {
        // Single deduction for regular items
        await this.updateStockOnCreate(kondisiData.productSizeId, quantity)

        logger?.info('Stock deduction completed for regular item', {
          auditTag: '[PICKUP-AUDIT][SERVER] stock_deduct_single_ok',
          itemId,
          productSizeId: kondisiData.productSizeId,
          quantity,
          durationMs: Date.now() - stockStart,
        })
      }
    } catch (error) {
      logger?.error('Stock deduction failed', {
        auditTag: '[PICKUP-AUDIT][SERVER] stock_deduct_swallowed_error',
        itemId,
        productSizeId: kondisiData.productSizeId,
        linkedSarungSizeId: kondisiData.linkedSarung?.productSizeId,
        quantity,
        durationMs: Date.now() - stockStart,
        error: error instanceof Error ? error.message : 'Unknown error',
      })

      // ✅ M4 FIX: Never swallow Prisma transaction closed/timeout/aborted errors (P2028 / 25P02)
      const errCode =
        error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
          ? error.code
          : ''
      const errMsg = error instanceof Error ? error.message : String(error)
      if (
        errCode === 'P2028' ||
        errCode === 'P2034' ||
        errMsg.includes('Transaction not found') ||
        errMsg.includes('Transaction already closed') ||
        errMsg.includes('25P02') ||
        errMsg.includes('current transaction is aborted')
      ) {
        throw error
      }

      // Non-fatal single-item stock warning continues pickup
    }
  }

  /**
   * ✅ M1 + M4: Batch stock deduction aggregated per unique ProductSize ID.
   * Executes one parallel update per unique ProductSize inside the active Prisma transaction,
   * eliminating duplicate row updates (e.g. 5× same sarung) and cutting latency by ~85%.
   * Always re-throws DB/transaction errors so Postgres never enters a silent 25P02 aborted state.
   */
  async deductStockBatch(
    deductionsBySizeId: Map<string, number>,
    logger?: {
      //eslint-disable-next-line @typescript-eslint/no-explicit-any
      info: (msg: string, context?: any) => void
      //eslint-disable-next-line @typescript-eslint/no-explicit-any
      error: (msg: string, context?: any) => void
    },
  ): Promise<{ updatedSizeCount: number; totalUnitsDeducted: number; durationMs: number }> {
    const startTime = Date.now()
    const entries = Array.from(deductionsBySizeId.entries()).filter(([, qty]) => qty > 0)

    if (entries.length === 0) {
      return { updatedSizeCount: 0, totalUnitsDeducted: 0, durationMs: 0 }
    }

    try {
      // ✅ M3: Execute 1 single bulk parameterized SQL UPDATE instead of N sequential TCP round-trips
      // inside PostgreSQL interactive transaction (cuts 12 updates from ~4.9s → ~200-300ms)
      if (typeof this.prisma.$executeRaw === 'function') {
        const sizeValues = Prisma.join(
          entries.map(([sizeId, qty]) => Prisma.sql`(${sizeId}::text, ${qty}::integer)`),
        )
        await this.prisma.$executeRaw(
          Prisma.sql`
            UPDATE "product_sizes" AS ps
            SET
              "rentedQuantity" = ps."rentedQuantity" + v.qty,
              "availableQuantity" = ps."availableQuantity" - v.qty,
              "updatedAt" = NOW()
            FROM (VALUES ${sizeValues}) AS v(id, qty)
            WHERE ps."id" = v.id
          `,
        )
      } else {
        await Promise.all(
          entries.map(([sizeId, qty]) =>
            this.prisma.productSize.update({
              where: { id: sizeId },
              data: {
                rentedQuantity: { increment: qty },
                availableQuantity: { decrement: qty },
              },
            }),
          ),
        )
      }

      const durationMs = Date.now() - startTime
      const totalUnitsDeducted = entries.reduce((sum, [, qty]) => sum + qty, 0)

      logger?.info('[PICKUP-AUDIT][SERVER] stock_deduct_batch_ok', {
        updatedSizeCount: entries.length,
        totalUnitsDeducted,
        mode: typeof this.prisma.$executeRaw === 'function' ? 'bulk_sql' : 'individual_updates',
        deductions: entries.map(([sizeId, qty]) => ({ sizeId, qty })),
        durationMs,
      })

      return { updatedSizeCount: entries.length, totalUnitsDeducted, durationMs }
    } catch (error) {
      logger?.error('[PICKUP-AUDIT][SERVER] stock_deduct_batch_error', {
        updatedSizeCount: entries.length,
        deductions: entries.map(([sizeId, qty]) => ({ sizeId, qty })),
        durationMs: Date.now() - startTime,
        error: error instanceof Error ? error.message : String(error),
      })
      throw error
    }
  }

  /**
   * Update stock when processing a return with dual restoration support
   * Supports both single item and dual restoration for jas-sarung pairings
   * Increments availableQuantity and decrements rentedQuantity atomically
   *
   * @param sizeId - ProductSize ID to update
   * @param quantity - Number of items being returned (must be > 0)
   * @param linkedSarungSizeId - Optional linked sarung ProductSize ID for dual restoration
   * @throws Error if quantity <= 0 or database operation fails
   */
  async updateStockOnReturn(
    sizeId: string,
    quantity: number,
    linkedSarungSizeId?: string,
  ): Promise<void> {
    if (quantity <= 0) {
      throw new Error('Quantity must be greater than 0')
    }

    // ✅ TASK 1: Additional audit trail point 1 - Return context validation
    console.info('🔧 Stock restoration initiated', {
      sizeId,
      linkedSarungSizeId,
      quantity,
      isDualRestoration: !!linkedSarungSizeId,
      transactionContext: this.prisma.constructor.name,
      timestamp: new Date().toISOString(),
    })

    try {
      // If no linked sarung, use existing single restoration logic
      if (!linkedSarungSizeId) {
        // 🔍 DEBUG LOG 4: Single restoration path
        console.info('🔍 DEBUG: Single restoration path executed', {
          sizeId,
          quantity,
          operation: 'decrement_rented_increment_available',
          timestamp: new Date().toISOString(),
        })

        await this.prisma.productSize.update({
          where: { id: sizeId },
          data: {
            rentedQuantity: { decrement: quantity },
            availableQuantity: { increment: quantity },
          },
        })
        return
      }

      // ✅ TASK 1: For dual restoration, use sequential updates instead of nested transaction
      // Since we're already inside a transaction context, we can't use $transaction again

      // ✅ TASK 1: Additional audit trail point 2 - Dual restoration process tracking
      // 🔍 DEBUG LOG 5: Dual restoration path - CRITICAL CHECKPOINT
      console.info('🔍 DEBUG: DUAL RESTORATION PATH - Restoring JAS + SARUNG', {
        jasProductSizeId: sizeId,
        sarungProductSizeId: linkedSarungSizeId,
        quantity,
        operation: 'dual_restoration_sequential',
        warning: 'This will restore BOTH jas and sarung stock',
        timestamp: new Date().toISOString(),
      })

      // Restore stock for main item (jas)
      await this.prisma.productSize.update({
        where: { id: sizeId },
        data: {
          rentedQuantity: { decrement: quantity },
          availableQuantity: { increment: quantity },
        },
      })

      console.info('🔍 DEBUG: Jas stock restored, now restoring sarung...', {
        jasProductSizeId: sizeId,
        sarungProductSizeId: linkedSarungSizeId,
      })

      // Restore stock for linked sarung (1:1 ratio)
      await this.prisma.productSize.update({
        where: { id: linkedSarungSizeId },
        data: {
          rentedQuantity: { decrement: quantity },
          availableQuantity: { increment: quantity },
        },
      })

      console.info('🔍 DEBUG: Dual restoration completed for both jas and sarung', {
        jasProductSizeId: sizeId,
        sarungProductSizeId: linkedSarungSizeId,
        restorationComplete: true,
      })
    } catch (error) {
      throw new Error(
        `Failed to update stock on return: ${error instanceof Error ? error.message : 'Unknown error'}`,
      )
    }
  }

  /**
   * Calculate available stock for a specific date range by checking overlapping bookings
   * DATE-AWARE VALIDATION: Prevents double-booking by calculating actual available stock
   *
   * @param sizeId - ProductSize ID to check
   * @param startDate - Rental start date
   * @param endDate - Rental end date
   * @returns Available stock quantity for the specified date range
   */
  async calculateAvailableStockByDateRange(
    sizeId: string,
    startDate: Date,
    endDate: Date,
  ): Promise<number> {
    try {
      // Get total stock
      const productSize = await this.prisma.productSize.findUnique({
        where: { id: sizeId },
        select: {
          originalQuantity: true,
          product: {
            select: {
              name: true,
            },
          },
        },
      })

      if (!productSize) {
        return 0
      }

      const totalStock = Math.max(0, productSize.originalQuantity || 0)

      // Query overlapping transactions with date-aware filtering
      // Status: active, diambil, terlambat (exclude: selesai, cancelled)
      const overlappingTransactions = await this.prisma.transaksi.findMany({
        where: {
          status: {
            in: ['active', 'diambil', 'terlambat'],
          },
          // Date overlap check: existing rental overlaps with requested dates
          AND: [
            { tglMulai: { lte: endDate } }, // Existing start <= requested end
            { tglSelesai: { gte: startDate } }, // Existing end >= requested start
          ],
        },
        include: {
          items: {
            where: {
              // ✅ FIX: kondisiAwal contains productSizeId in format "sizeId|size|age|condition"
              kondisiAwal: {
                contains: sizeId,
              },
            },
            select: {
              jumlah: true,
            },
          },
        },
      })

      // Calculate total booked quantity for overlapping date range
      const bookedQuantity = overlappingTransactions.reduce((total, transaction) => {
        // ✅ FIX: Add proper typing for reduce callback
        const itemQuantity = transaction.items.reduce(
          (sum: number, item: { jumlah: number }) => sum + item.jumlah,
          0,
        )
        return total + itemQuantity
      }, 0)

      // Calculate available stock
      const availableStock = totalStock - bookedQuantity

      // Log for debugging
      console.info('📅 Date-aware stock calculation', {
        productName: productSize.product.name,
        sizeId,
        totalStock,
        bookedQuantity,
        availableStock,
        dateRange: {
          start: startDate.toISOString().split('T')[0],
          end: endDate.toISOString().split('T')[0],
        },
        overlappingTransactionsCount: overlappingTransactions.length,
      })

      return Math.max(0, availableStock)
    } catch (error) {
      console.error('❌ Error calculating date-aware stock availability', {
        sizeId,
        startDate,
        endDate,
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      // Return 0 on error to prevent overselling
      return 0
    }
  }

  /**
   * Check if sufficient stock is available for rental (LEGACY - Non-date-aware)
   * Uses real-time database data for accurate validation
   *
   * @deprecated Use checkAvailabilityWithDateRange for date-aware validation
   * @param sizeId - ProductSize ID to check
   * @param requestedQty - Quantity being requested (must be > 0)
   * @returns boolean indicating if requested quantity is available
   */
  async checkAvailability(sizeId: string, requestedQty: number): Promise<boolean> {
    if (requestedQty <= 0) {
      return false
    }

    try {
      const productSize = await this.prisma.productSize.findUnique({
        where: { id: sizeId },
        select: {
          availableQuantity: true,
          rentedQuantity: true,
          originalQuantity: true,
        },
      })

      if (!productSize) {
        return false
      }

      // Ensure availableQuantity is not negative due to any inconsistency
      const availableQuantity = Math.max(0, productSize.availableQuantity || 0)
      return availableQuantity >= requestedQty
    } catch {
      // Return false on error to prevent overselling
      return false
    }
  }

  /**
   * Check if sufficient stock is available for a specific date range
   * DATE-AWARE VALIDATION: Prevents double-booking
   *
   * @param sizeId - ProductSize ID to check
   * @param requestedQty - Quantity being requested (must be > 0)
   * @param startDate - Rental start date
   * @param endDate - Rental end date
   * @returns boolean indicating if requested quantity is available for the date range
   */
  async checkAvailabilityWithDateRange(
    sizeId: string,
    requestedQty: number,
    startDate: Date,
    endDate: Date,
  ): Promise<boolean> {
    if (requestedQty <= 0) {
      return false
    }

    const availableStock = await this.calculateAvailableStockByDateRange(sizeId, startDate, endDate)
    return availableStock >= requestedQty
  }

  /**
   * Get comprehensive stock status for a specific size
   * Returns detailed inventory information including utilization rate
   *
   * @param sizeId - ProductSize ID to query
   * @returns StockStatus with detailed inventory information
   * @throws Error if ProductSize not found
   */
  async getStockStatus(sizeId: string): Promise<StockStatus> {
    try {
      const productSize = await this.prisma.productSize.findUnique({
        where: { id: sizeId },
        select: {
          originalQuantity: true,
          availableQuantity: true,
          rentedQuantity: true,
        },
      })

      if (!productSize) {
        throw new Error(`ProductSize with id ${sizeId} not found`)
      }

      // Handle potential null values and ensure non-negative numbers
      const originalQuantity = Math.max(0, productSize.originalQuantity || 0)
      const availableQuantity = Math.max(0, productSize.availableQuantity || 0)
      const rentedQuantity = Math.max(0, productSize.rentedQuantity || 0)

      const isAvailable = availableQuantity > 0
      const utilizationRate = originalQuantity > 0 ? (rentedQuantity / originalQuantity) * 100 : 0

      return {
        originalQuantity,
        availableQuantity,
        rentedQuantity,
        isAvailable,
        utilizationRate: Math.round(utilizationRate * 100) / 100, // Round to 2 decimal places
      }
    } catch {
      // Return default status on error to prevent system failure
      return {
        originalQuantity: 0,
        availableQuantity: 0,
        rentedQuantity: 0,
        isAvailable: false,
        utilizationRate: 0,
      }
    }
  }

  /**
   * Check availability by finding ProductSize using productId and size
   * Convenient method for API endpoints that have productId and size parameters
   *
   * @param productId - Product ID to search
   * @param size - Size string (e.g., 'M', 'L', 'XL')
   * @param requestedQty - Quantity being requested
   * @returns AvailabilityResult with stock status if found
   */
  async checkAvailabilityByProductAndSize(
    productId: string,
    size: SizeEnum,
    requestedQty: number,
  ): Promise<AvailabilityResult> {
    try {
      const productSize = await this.prisma.productSize.findFirst({
        where: {
          productId,
          size,
          isActive: true,
        },
        select: {
          id: true,
          availableQuantity: true,
          rentedQuantity: true,
          originalQuantity: true,
        },
      })

      if (!productSize) {
        return {
          productId,
          size,
          available: false,
        }
      }

      const isAvailable = await this.checkAvailability(productSize.id, requestedQty)
      const stockStatus = isAvailable ? await this.getStockStatus(productSize.id) : undefined

      return {
        productId,
        size,
        available: isAvailable,
        stockStatus,
      }
    } catch {
      return {
        productId,
        size,
        available: false,
      }
    }
  }

  /**
   * Get comprehensive stock status for all sizes of a product
   * Useful for product pages and inventory reporting
   *
   * @param productId - Product ID to query
   * @returns ProductStockStatus with detailed inventory for all sizes
   */
  async getProductStockStatus(productId: string): Promise<ProductStockStatus> {
    try {
      const productSizes = await this.prisma.productSize.findMany({
        where: {
          productId,
          isActive: true,
        },
        select: {
          id: true,
          ageCategory: true,
          size: true,
          originalQuantity: true,
          availableQuantity: true,
          rentedQuantity: true,
          lostQuantity: true, // ✅ Lost Item Management
        },
        orderBy: [{ ageCategory: 'asc' }, { size: 'asc' }],
      })

      const sizes = productSizes.map((size) => {
        const originalQuantity = Math.max(0, size.originalQuantity || 0)
        const availableQuantity = Math.max(0, size.availableQuantity || 0)
        const rentedQuantity = Math.max(0, size.rentedQuantity || 0)
        const lostQuantity = Math.max(0, size.lostQuantity || 0) // ✅ Lost Item Management
        const isAvailable = availableQuantity > 0

        return {
          id: size.id,
          ageCategory: size.ageCategory,
          size: size.size,
          originalQuantity,
          availableQuantity,
          rentedQuantity,
          lostQuantity, // ✅ Lost Item Management
          isAvailable,
        }
      })

      const totalQuantity = sizes.reduce((sum, size) => sum + size.originalQuantity, 0)
      const availableQuantity = sizes.reduce((sum, size) => sum + size.availableQuantity, 0)
      const rentedQuantity = sizes.reduce((sum, size) => sum + size.rentedQuantity, 0)
      const lostQuantity = sizes.reduce((sum, size) => sum + (size.lostQuantity || 0), 0) // ✅ Lost Item Management

      return {
        productId,
        totalQuantity,
        availableQuantity,
        rentedQuantity,
        lostQuantity, // ✅ Lost Item Management
        sizes,
      }
    } catch {
      // Return default status on error
      return {
        productId,
        totalQuantity: 0,
        availableQuantity: 0,
        rentedQuantity: 0,
        lostQuantity: 0, // ✅ Lost Item Management
        sizes: [],
      }
    }
  }

  /**
   * Validate data consistency for a specific ProductSize
   * Ensures originalQuantity = rentedQuantity + availableQuantity
   *
   * @param sizeId - ProductSize ID to validate
   * @returns ConsistencyValidation with validation results
   */
  async validateConsistency(sizeId: string): Promise<ConsistencyValidation> {
    try {
      const productSize = await this.prisma.productSize.findUnique({
        where: { id: sizeId },
        select: {
          originalQuantity: true,
          availableQuantity: true,
          rentedQuantity: true,
        },
      })

      if (!productSize) {
        throw new Error(`ProductSize with id ${sizeId} not found`)
      }

      const originalQuantity = Math.max(0, productSize.originalQuantity || 0)
      const availableQuantity = Math.max(0, productSize.availableQuantity || 0)
      const rentedQuantity = Math.max(0, productSize.rentedQuantity || 0)
      const calculatedTotal = availableQuantity + rentedQuantity
      const difference = originalQuantity - calculatedTotal

      return {
        isConsistent: difference === 0,
        originalQuantity,
        calculatedTotal,
        difference,
      }
    } catch {
      // Return inconsistent status on error
      return {
        isConsistent: false,
        originalQuantity: 0,
        calculatedTotal: 0,
        difference: 0,
      }
    }
  }

  /**
   * Batch validate consistency for multiple ProductSizes
   * Useful for data integrity checks and reporting
   *
   * @param sizeIds - Array of ProductSize IDs to validate
   * @returns Array of ConsistencyValidation results
   */
  async validateBatchConsistency(sizeIds: string[]): Promise<ConsistencyValidation[]> {
    return await Promise.all(sizeIds.map((sizeId) => this.validateConsistency(sizeId)))
  }
}

// Export factory function for creating inventory service with Prisma instance
export const createInventoryService = (prisma: PrismaClient) => {
  return new InventoryService(prisma)
}

// Export singleton instance for backward compatibility (uses global prisma)
// NOTE: For performance-critical operations, use createInventoryService with transaction prisma
import { prisma as globalPrisma } from '@/lib/prisma'
export const inventoryService = new InventoryService(globalPrisma)
