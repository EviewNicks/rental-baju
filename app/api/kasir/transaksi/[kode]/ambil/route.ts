/**
 * Pickup API Endpoint - TSK-22
 * PATCH /api/kasir/transaksi/[kode]/ambil
 * Process item pickup from transaction
 */

import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { createPickupService } from '../../../../../../features/kasir/services/pickupService'
import { pickupRequestSchema } from '../../../../../../features/kasir/lib/validation/kasirSchema'
import { TransaksiService } from '../../../../../../features/kasir/services/transaksiService'
import { requirePermission, withRateLimit } from '@/lib/auth-middleware'

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ kode: string }> }
) {
  const routeStartedAt = Date.now()
  const timingsMs: Record<string, number> = {}
  const { kode } = await params
  const correlationId =
    request.headers.get('x-pickup-correlation-id') ||
    `pickup-${kode}-${routeStartedAt}-${Math.random().toString(36).slice(2, 9)}`

  const jsonWithAudit = (body: Record<string, unknown>, status: number = 200) => {
    const response = NextResponse.json(
      {
        ...body,
        correlationId,
        timingsMs: {
          ...timingsMs,
          routeTotalMs: Date.now() - routeStartedAt,
        },
      },
      {
        status,
        headers: {
          'x-pickup-correlation-id': correlationId,
        },
      },
    )
    response.headers?.set('x-pickup-correlation-id', correlationId)
    return response
  }

  try {
    // Log request start for audit & monitoring (M3)
    console.info('[PICKUP-AUDIT][SERVER] route_start', {
      correlationId,
      transactionCode: kode,
      clientIP: request.headers.get('x-forwarded-for') || 'unknown',
      userAgent: request.headers.get('user-agent') || 'unknown',
      timestamp: new Date().toISOString(),
    })

    // 2. Rate limiting check
    const tRateLimit = Date.now()
    const clientIP = request.headers.get('x-forwarded-for') || 'unknown'
    const rateLimitResult = await withRateLimit(`transaksi-pickup-${clientIP}`, 50, 60000)
    timingsMs.rateLimitMs = Date.now() - tRateLimit
    if (rateLimitResult.error) {
      console.warn('[PICKUP-AUDIT][SERVER] rate_limit_blocked', {
        correlationId,
        transactionCode: kode,
        durationMs: timingsMs.rateLimitMs,
      })
      return rateLimitResult.error
    }

    // 3. Authentication and permission check
    const tAuth = Date.now()
    const authResult = await requirePermission('transaksi', 'update')
    timingsMs.authMs = Date.now() - tAuth
    if (authResult.error) {
      console.warn('[PICKUP-AUDIT][SERVER] auth_failed', {
        correlationId,
        transactionCode: kode,
        durationMs: timingsMs.authMs,
      })
      return authResult.error
    }
    const { user } = authResult

    // 4. Parse and validate request body
    const tZod = Date.now()
    const body = await request.json()
    const validation = pickupRequestSchema.safeParse(body)
    timingsMs.zodValidationMs = Date.now() - tZod

    if (!validation.success) {
      console.warn('[PICKUP-AUDIT][SERVER] zod_validation_failed', {
        correlationId,
        transactionCode: kode,
        durationMs: timingsMs.zodValidationMs,
        errors: validation.error.flatten(),
      })
      return jsonWithAudit(
        {
          success: false,
          message: 'Validation failed',
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid request data',
            details: validation.error.flatten(),
          },
        },
        400,
      )
    }

    const { items, catatan } = validation.data
    console.info('[PICKUP-AUDIT][SERVER] zod_validation_passed', {
      correlationId,
      transactionCode: kode,
      userId: user.id,
      itemCount: items.length,
      totalQty: items.reduce((sum, i) => sum + i.jumlahDiambil, 0),
      hasCatatan: Boolean(catatan),
      timingsMs,
    })

    // 5. ✅ M1: Lightweight transaction fetch for validation (replaces heavy 2.5s getTransaksiByCode)
    const transaksiService = new TransaksiService(prisma, user.id)

    const tFetchTx = Date.now()
    const transaction = await prisma.transaksi.findUnique({
      where: { kode },
      select: {
        id: true,
        kode: true,
        status: true,
        items: {
          select: {
            id: true,
            produkId: true,
            jumlah: true,
            jumlahDiambil: true,
            hargaSewa: true,
            durasi: true,
            subtotal: true,
            kondisiAwal: true,
            statusKembali: true,
            totalReturnPenalty: true,
            produk: {
              select: {
                id: true,
                name: true,
                code: true,
              },
            },
          },
        },
      },
    })
    timingsMs.fetchTransactionMs = Date.now() - tFetchTx

    if (!transaction) {
      console.warn('[PICKUP-AUDIT][SERVER] fetch_transaction_not_found', {
        correlationId,
        transactionCode: kode,
        durationMs: timingsMs.fetchTransactionMs,
      })
      return jsonWithAudit(
        {
          success: false,
          message: 'Transaction not found',
          error: {
            code: 'TRANSACTION_NOT_FOUND',
            message: `Transaksi dengan kode ${kode} tidak ditemukan`,
          },
        },
        404,
      )
    }

    console.info('[PICKUP-AUDIT][SERVER] fetch_transaction_done', {
      correlationId,
      transactionCode: kode,
      transactionId: transaction.id,
      dbStatus: transaction.status,
      dbItemCount: transaction.items.length,
      durationMs: timingsMs.fetchTransactionMs,
    })

    // 6. Create pickup service
    const pickupService = createPickupService(prisma, user.id, transaksiService)

    // 7. ✅ M1: Validate once using lightweight fetched transaction data (no redundant re-fetch!)
    const tValData = Date.now()
    const validationResult = await pickupService.validatePickupRequestWithData(
      transaction as unknown as Parameters<typeof pickupService.validatePickupRequestWithData>[0],
      items,
      catatan,
    )
    timingsMs.validateWithDataMs = Date.now() - tValData

    console.info('[PICKUP-AUDIT][SERVER] route_validate_with_data_done', {
      correlationId,
      transactionCode: kode,
      valid: validationResult.valid,
      errors: validationResult.errors,
      warnings: validationResult.warnings,
      durationMs: timingsMs.validateWithDataMs,
    })

    if (!validationResult.valid) {
      return jsonWithAudit(
        {
          success: false,
          message: 'Validation failed',
          error: {
            code: 'VALIDATION_ERROR',
            message: validationResult.errors.join(', '),
          },
        },
        400,
      )
    }

    // 8. Process pickup using PickupService (skip redundant validation query inside service)
    const tProcess = Date.now()
    const result = await pickupService.processPickup(
      transaction.id,
      items,
      catatan,
      correlationId,
      { skipRevalidation: true },
    )
    timingsMs.processPickupMs = Date.now() - tProcess
    if (result.timingsMs) {
      Object.assign(timingsMs, result.timingsMs)
    }

    if (!result.success) {
      console.warn('[PICKUP-AUDIT][SERVER] process_pickup_returned_false', {
        correlationId,
        transactionCode: kode,
        message: result.message,
        error: result.error,
        timingsMs,
      })
      return jsonWithAudit(
        {
          success: false,
          message: result.message,
          error: {
            code: 'PICKUP_PROCESSING_FAILED',
            message: result.error || 'Failed to process pickup',
          },
        },
        400,
      )
    }

    // 9. Status update is now handled within processPickup() transaction
    // to avoid nested transaction issues and ensure atomicity
    // await pickupService.updateTransactionPickupStatus(transaction.id) // REMOVED - causes nested transaction error

    // 10. ✅ PHASE 2 + M3: Safe response transformation (handles lightweight in-TX snapshot without postTxFetch)
    const toNum = (v: unknown) =>
      v && typeof v === 'object' && 'toNumber' in v && typeof (v as { toNumber: () => number }).toNumber === 'function'
        ? (v as { toNumber: () => number }).toNumber()
        : Number(v || 0)
    const toIso = (v: unknown) =>
      v instanceof Date ? v.toISOString() : typeof v === 'string' ? v : undefined

    const transformedTransaction = {
      ...result.transaction,
      totalHarga: toNum(result.transaction.totalHarga),
      jumlahBayar: toNum(result.transaction.jumlahBayar),
      sisaBayar: toNum(result.transaction.sisaBayar),
      tglMulai: toIso(result.transaction.tglMulai),
      tglSelesai: toIso(result.transaction.tglSelesai),
      tglKembali: toIso(result.transaction.tglKembali),
      createdAt: toIso(result.transaction.createdAt),
      updatedAt: toIso(result.transaction.updatedAt),
      fullItems: result.transaction.items.map((item) => ({
        ...item,
        hargaSewa: toNum(item.hargaSewa),
        subtotal: toNum(item.subtotal),
        produk: {
          ...item.produk,
        },
      })),
      pembayaran: result.transaction.pembayaran?.map((payment) => ({
        ...payment,
        jumlah: toNum(payment.jumlah),
        createdAt: toIso(payment.createdAt),
      })),
      aktivitas: result.transaction.aktivitas?.map((activity) => ({
        ...activity,
        createdAt: toIso(activity.createdAt),
      })),
    }

    // 11. Log success and return response
    console.info('[PICKUP-AUDIT][SERVER] route_success', {
      correlationId,
      transactionCode: kode,
      totalItems: items.reduce((sum, item) => sum + item.jumlahDiambil, 0),
      userId: user.id,
      timingsMs: {
        ...timingsMs,
        routeTotalMs: Date.now() - routeStartedAt,
      },
      timestamp: new Date().toISOString(),
    })

    return jsonWithAudit({
      success: true,
      message: result.message,
      data: {
        transaction: transformedTransaction,
      },
    })

  } catch (error) {
    const errWithMeta = error as Error & {
      prismaCode?: string
      timingsMs?: Record<string, number>
      rawMessage?: string
    }
    if (errWithMeta?.timingsMs) {
      Object.assign(timingsMs, errWithMeta.timingsMs)
    }
    const prismaCode = errWithMeta?.prismaCode

    // Enhanced error logging with context & full phase timings (M3)
    console.error('[PICKUP-AUDIT][SERVER] route_catch_error', {
      correlationId,
      transactionCode: kode,
      prismaCode,
      timingsMs: {
        ...timingsMs,
        routeTotalMs: Date.now() - routeStartedAt,
      },
      error: error instanceof Error ? {
        message: error.message,
        rawMessage: errWithMeta?.rawMessage,
        stack: error.stack,
        name: error.name,
      } : {
        message: 'Unknown error',
        type: typeof error,
      },
      timestamp: new Date().toISOString(),
      clientIP: request.headers.get('x-forwarded-for') || 'unknown',
    })

    // Handle not found errors
    if (error instanceof Error && error.message.includes('tidak ditemukan')) {
      return jsonWithAudit(
        {
          success: false,
          error: {
            message: 'Transaksi tidak ditemukan',
            code: 'NOT_FOUND',
            prismaCode,
          },
        },
        404,
      )
    }

    // Handle Prisma transaction timeout explicitly for diagnosis
    if (
      prismaCode === 'P2028' ||
      (error instanceof Error &&
        (error.message.includes('Transaction already closed') ||
          error.message.includes('Expired transaction')))
    ) {
      return jsonWithAudit(
        {
          success: false,
          error: {
            message: error instanceof Error ? error.message : 'Transaksi database timeout (P2028)',
            code: 'TRANSACTION_TIMEOUT',
            prismaCode: prismaCode || 'P2028',
          },
        },
        504,
      )
    }

    // Handle business logic errors
    if (error instanceof Error) {
      if (error.message.includes('pickup') || error.message.includes('pengambilan')) {
        return jsonWithAudit(
          {
            success: false,
            error: {
              message: error.message,
              code: 'PICKUP_ERROR',
              prismaCode,
            },
          },
          400,
        )
      }

      if (error.message.includes('validasi') || error.message.includes('validation')) {
        return jsonWithAudit(
          {
            success: false,
            error: {
              message: error.message,
              code: 'VALIDATION_ERROR',
              prismaCode,
            },
          },
          400,
        )
      }

      return jsonWithAudit(
        {
          success: false,
          error: {
            message: error.message,
            code: 'BUSINESS_ERROR',
            prismaCode,
          },
        },
        400,
      )
    }

    // Handle database connection errors
    if (error && typeof error === 'object' && 'message' in error &&
        typeof error.message === 'string' && error.message.includes('connection pool')) {
      return jsonWithAudit(
        {
          success: false,
          error: {
            message: 'Database connection timeout. Please try again.',
            code: 'CONNECTION_ERROR',
            prismaCode,
          },
        },
        503,
      )
    }

    // Generic server error
    return jsonWithAudit(
      {
        success: false,
        error: {
          message: 'Internal server error',
          code: 'INTERNAL_ERROR',
          prismaCode,
        },
      },
      500,
    )
  }
}

// Method not allowed for other HTTP methods
export async function GET() {
  return NextResponse.json(
    { 
      success: false,
      message: 'Method not allowed',
      error: { code: 'METHOD_NOT_ALLOWED', message: 'Only PATCH method is supported' }
    },
    { status: 405 }
  )
}

export async function POST() {
  return NextResponse.json(
    { 
      success: false,
      message: 'Method not allowed',
      error: { code: 'METHOD_NOT_ALLOWED', message: 'Only PATCH method is supported' }
    },
    { status: 405 }
  )
}

export async function PUT() {
  return NextResponse.json(
    { 
      success: false,
      message: 'Method not allowed',
      error: { code: 'METHOD_NOT_ALLOWED', message: 'Only PATCH method is supported' }
    },
    { status: 405 }
  )
}

export async function DELETE() {
  return NextResponse.json(
    { 
      success: false,
      message: 'Method not allowed',
      error: { code: 'METHOD_NOT_ALLOWED', message: 'Only PATCH method is supported' }
    },
    { status: 405 }
  )
}