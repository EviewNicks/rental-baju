/**
 * Integration Tests: Transaction Status & Badge Single Source of Truth (Must-Have M1-M4 & Should-Have S1-S2)
 *
 * Tests end-to-end flows across:
 * - UnifiedReturnService (M1): Atomic status persistence to 'selesai' / 'pending_resolution' on return
 * - TransaksiService.getTransaksiList & getTransaksiStats (M2, M4, S1, S2): Single Source of Truth,
 *   full-item evaluation (no take: 2 truncation mismatch), unpicked bookings not marked overdue
 * - GET /api/kasir/transaksi/[kode] (M3): Self-healing auto-correct for stuck 'terlambat' transactions
 *   like TXN-20261115-006
 */

import { NextRequest } from 'next/server'
import { Decimal } from '@prisma/client/runtime/library'
import { TransaksiService } from '@/features/kasir/services/transaksiService'
import { UnifiedReturnService } from '@/features/kasir/services/returnService'
import { GET as getTransactionDetail } from '@/app/api/kasir/transaksi/[kode]/route'
import { GET as getTransactionList } from '@/app/api/kasir/transaksi/route'
import { prisma } from '@/lib/prisma'

// Mock Clerk auth for list endpoint
jest.mock('@clerk/nextjs/server', () => ({
  auth: jest.fn().mockResolvedValue({ userId: 'kasir-test-1' }),
}))

// Mock auth-middleware for detail endpoint
jest.mock('@/lib/auth-middleware', () => ({
  requirePermission: jest.fn().mockResolvedValue({
    user: { id: 'kasir-test-1', name: 'Kasir Test' },
  }),
  withRateLimit: jest.fn().mockResolvedValue({ error: null }),
}))

// Mock Prisma
jest.mock('@/lib/prisma', () => ({
  prisma: {
    $transaction: jest.fn(),
    transaksi: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      update: jest.fn(),
    },
    transaksiItem: {
      findMany: jest.fn(),
      update: jest.fn(),
    },
    transaksiItemReturn: {
      createMany: jest.fn(),
      findMany: jest.fn(),
    },
    product: {
      findMany: jest.fn(),
    },
    productSize: {
      findMany: jest.fn(),
      update: jest.fn(),
    },
    pembayaran: {
      create: jest.fn(),
    },
    aktivitasTransaksi: {
      create: jest.fn(),
    },
  },
}))

function createMockRequest(url: string): NextRequest {
  const reqUrl = new URL(url)
  return {
    url: reqUrl.toString(),
    headers: {
      get: (name: string) => (name.toLowerCase() === 'x-forwarded-for' ? '127.0.0.1' : null),
    },
  } as unknown as NextRequest
}

describe('Integration Tests: Transaction Status & Badge Single Source of Truth', () => {
  const pastDueDate = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000) // 2 days ago
  const futureDueDate = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000) // 3 days from now
  const startDate = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000)

  beforeEach(() => {
    jest.clearAllMocks()
    ;(prisma.$transaction as jest.Mock).mockImplementation(
      async (cb: (tx: typeof prisma) => Promise<unknown>) => cb(prisma),
    )
  })

  // ============================================================================
  // M1: UnifiedReturnService Atomic Status Update on Return
  // ============================================================================
  describe('M1: UnifiedReturnService persists status=selesai / pending_resolution atomically', () => {
    const txId = '11111111-1111-4111-8111-111111111111'
    const jasItemId = '22222222-2222-4222-8222-222222222222'
    const sarungItemId = '33333333-3333-4333-8333-333333333333'
    const jasProdId = '44444444-4444-4444-8444-444444444444'
    const sarungProdId = '55555555-5555-4555-8555-555555555555'
    const jasSizeId = '66666666-6666-4666-8666-666666666666'

    function setupReturnMocks(options: {
      dbStatus: string
      tglSelesai: Date
      items: Array<{
        id: string
        produkId: string
        name: string
        jumlah: number
        jumlahDiambil: number
        statusKembali: string
        kondisiAwal: string | null
        existingReturns?: Array<{
          id: string
          kondisiAkhir: string
          jumlahKembali: number
          penaltyAmount: Decimal
          resolutionStatus: string | null
        }>
      }>
    }) {
      const txObj = {
        id: txId,
        kode: 'TXN-20261115-006',
        status: options.dbStatus,
        tglMulai: startDate,
        tglSelesai: options.tglSelesai,
        sisaBayar: new Decimal(0),
        createdAt: startDate,
        updatedAt: startDate,
        penyewa: {
          id: 'cust-1',
          nama: 'AULIA',
          telepon: '082346535323',
          alamat: 'Makassar',
        },
        items: options.items.map((item) => ({
          id: item.id,
          produkId: item.produkId,
          produk: {
            id: item.produkId,
            code: 'PRD-01',
            name: item.name,
            modalAwal: new Decimal(300000),
          },
          jumlah: item.jumlah,
          jumlahDiambil: item.jumlahDiambil,
          hargaSewa: new Decimal(150000),
          durasi: 3,
          subtotal: new Decimal(150000),
          kondisiAwal: item.kondisiAwal,
          statusKembali: item.statusKembali,
          returnConditions: item.existingReturns || [],
        })),
      }

      ;(prisma.transaksi.findUnique as jest.Mock).mockResolvedValue(txObj)
      ;(prisma.product.findMany as jest.Mock).mockResolvedValue(
        options.items.map((i) => ({
          id: i.produkId,
          isActive: true,
          sizes: [{ originalQuantity: 5, rentedQuantity: 1 }],
        })),
      )
      ;(prisma.productSize.findMany as jest.Mock).mockResolvedValue([
        { id: jasSizeId, size: 'L', productId: jasProdId },
      ])
      ;(prisma.transaksiItemReturn.findMany as jest.Mock).mockResolvedValue([])
      ;(prisma.transaksiItemReturn.createMany as jest.Mock).mockResolvedValue({ count: 1 })
      ;(prisma.transaksiItem.update as jest.Mock).mockResolvedValue({})
      ;(prisma.productSize.update as jest.Mock).mockResolvedValue({})
      ;(prisma.pembayaran.create as jest.Mock).mockResolvedValue({})
      ;(prisma.transaksi.update as jest.Mock).mockResolvedValue({ ...txObj, status: 'selesai' })
      ;(prisma.aktivitasTransaksi.create as jest.Mock).mockResolvedValue({})
    }

    it('1.1 Returning all picked-up items (even when late & with unpicked item jumlahDiambil=0) updates DB transaksi.status to selesai', async () => {
      setupReturnMocks({
        dbStatus: 'terlambat',
        tglSelesai: pastDueDate,
        items: [
          {
            id: jasItemId,
            produkId: jasProdId,
            name: 'Jas Jaguar Abu',
            jumlah: 1,
            jumlahDiambil: 1,
            statusKembali: 'belum',
            kondisiAwal: JSON.stringify({
              productSizeId: jasSizeId,
              size: 'L',
              ageCategory: 'ADULT',
            }),
          },
          {
            id: sarungItemId,
            produkId: sarungProdId,
            name: 'Sarung Hitam Gold',
            jumlah: 1,
            jumlahDiambil: 0, // Unpicked / bonus item
            statusKembali: 'belum',
            kondisiAwal: null,
          },
        ],
      })

      const returnService = new UnifiedReturnService(prisma as never, 'kasir-test-1')
      const result = await returnService.processUnifiedReturn(txId, {
        items: [
          {
            itemId: jasItemId,
            conditions: [
              {
                kondisiAkhir: 'Baik',
                jumlahKembali: 1,
                conditionCategory: 'BAIK',
                useManualPricing: false,
                manualPrice: 0,
              },
            ],
          },
        ],
        tglKembali: new Date().toISOString(),
      })

      expect(result.success).toBe(true)
      expect(prisma.transaksi.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: txId },
          data: expect.objectContaining({
            status: 'selesai',
            tglKembali: expect.any(Date),
          }),
        }),
      )
    })

    it('1.2 Partial return (1 of 2 picked-up items returned) must NOT update transaksi.status to selesai', async () => {
      setupReturnMocks({
        dbStatus: 'diambil',
        tglSelesai: futureDueDate,
        items: [
          {
            id: jasItemId,
            produkId: jasProdId,
            name: 'Jas Jaguar Abu',
            jumlah: 1,
            jumlahDiambil: 1,
            statusKembali: 'belum',
            kondisiAwal: JSON.stringify({
              productSizeId: jasSizeId,
              size: 'L',
              ageCategory: 'ADULT',
            }),
          },
          {
            id: sarungItemId,
            produkId: sarungProdId,
            name: 'Sarung Hitam Gold',
            jumlah: 1,
            jumlahDiambil: 1, // Still out with customer!
            statusKembali: 'belum',
            kondisiAwal: null,
          },
        ],
      })

      const returnService = new UnifiedReturnService(prisma as never, 'kasir-test-1')
      const result = await returnService.processUnifiedReturn(txId, {
        items: [
          {
            itemId: jasItemId,
            conditions: [
              {
                kondisiAkhir: 'Baik',
                jumlahKembali: 1,
                conditionCategory: 'BAIK',
                useManualPricing: false,
                manualPrice: 0,
              },
            ],
          },
        ],
      })

      expect(result.success).toBe(true)
      expect(prisma.transaksi.update).not.toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: 'selesai' }),
        }),
      )
    })

    it('1.3 Return with HILANG item from diambil/terlambat updates transaksi.status to pending_resolution', async () => {
      setupReturnMocks({
        dbStatus: 'diambil',
        tglSelesai: pastDueDate,
        items: [
          {
            id: jasItemId,
            produkId: jasProdId,
            name: 'Jas Jaguar Abu',
            jumlah: 1,
            jumlahDiambil: 1,
            statusKembali: 'belum',
            kondisiAwal: JSON.stringify({
              productSizeId: jasSizeId,
              size: 'L',
              ageCategory: 'ADULT',
            }),
          },
        ],
      })

      const returnService = new UnifiedReturnService(prisma as never, 'kasir-test-1')
      const result = await returnService.processUnifiedReturn(txId, {
        items: [
          {
            itemId: jasItemId,
            conditions: [
              {
                kondisiAkhir: 'Hilang',
                jumlahKembali: 1,
                conditionCategory: 'HILANG',
                useManualPricing: true,
                manualPrice: 300000,
              },
            ],
          },
        ],
      })

      expect(result.success).toBe(true)
      expect(prisma.transaksi.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: txId },
          data: expect.objectContaining({
            status: 'pending_resolution',
          }),
        }),
      )
    })
  })

  // ============================================================================
  // M3: GET /api/kasir/transaksi/[kode] Self-Healing for Stuck 'terlambat'
  // ============================================================================
  describe('M3: GET /api/kasir/transaksi/[kode] self-heals stuck terlambat transactions (TXN-20261115-006)', () => {
    it('2.1 Returns status=selesai AND persists status=selesai to DB when TXN-20261115-006 was stuck in terlambat/diambil', async () => {
      const stuckTx = {
        id: 'tx-stuck-006',
        kode: 'TXN-20261115-006',
        status: 'terlambat', // Stuck in DB!
        totalHarga: new Decimal(150000),
        jumlahBayar: new Decimal(150000),
        sisaBayar: new Decimal(0),
        tglMulai: startDate,
        tglSelesai: pastDueDate,
        tglKembali: null,
        metodeBayar: 'tunai',
        catatan: null,
        discountType: null,
        discountValue: null,
        createdBy: 'kasir-test-1',
        createdAt: startDate,
        updatedAt: startDate,
        penyewa: {
          id: 'cust-aulia',
          nama: 'AULIA',
          telepon: '082346535323',
          alamat: 'Makassar',
          nik: null,
          email: null,
        },
        kasir: {
          id: 'kasir-fida',
          nama: 'Fida',
          isActive: true,
          createdAt: startDate,
          updatedAt: startDate,
        },
        items: [
          {
            id: 'item-jas',
            produkId: 'prod-jas',
            produk: {
              id: 'prod-jas',
              code: 'JAS-01',
              name: 'Jas Jaguar Abu',
              modalAwal: new Decimal(300000),
              imageUrl: null,
              size: 'L',
              category: { id: 'cat-1', name: 'Jas' },
            },
            jumlah: 1,
            jumlahDiambil: 1,
            hargaSewa: new Decimal(150000),
            durasi: 3,
            subtotal: new Decimal(150000),
            kondisiAwal: null,
            kondisiAkhir: 'Baik',
            statusKembali: 'lengkap',
            returnConditions: [
              {
                id: 'ret-1',
                kondisiAkhir: 'Baik',
                jumlahKembali: 1,
                penaltyAmount: new Decimal(0),
                modalAwalUsed: null,
                resolutionStatus: null,
                resolutionDate: null,
                createdAt: pastDueDate,
                createdBy: 'kasir-test-1',
              },
            ],
          },
          {
            id: 'item-sarung',
            produkId: 'prod-sarung',
            produk: {
              id: 'prod-sarung',
              code: 'SRG-01',
              name: 'Sarung Hitam Gold',
              modalAwal: new Decimal(100000),
              imageUrl: null,
              size: 'ALL',
              category: { id: 'cat-2', name: 'Sarung' },
            },
            jumlah: 1,
            jumlahDiambil: 0, // Bonus/unpicked item
            hargaSewa: new Decimal(0),
            durasi: 3,
            subtotal: new Decimal(0),
            kondisiAwal: null,
            kondisiAkhir: null,
            statusKembali: 'belum',
            returnConditions: [],
          },
        ],
        pembayaran: [],
        aktivitas: [],
      }

      ;(prisma.transaksi.findUnique as jest.Mock).mockResolvedValue(stuckTx)
      ;(prisma.transaksiItem.findMany as jest.Mock).mockResolvedValue(stuckTx.items)
      ;(prisma.transaksi.update as jest.Mock).mockResolvedValue({ ...stuckTx, status: 'selesai' })
      ;(prisma.aktivitasTransaksi.create as jest.Mock).mockResolvedValue({})

      const req = createMockRequest('http://localhost:3000/api/kasir/transaksi/TXN-20261115-006')
      const res = await getTransactionDetail(req, {
        params: Promise.resolve({ kode: 'TXN-20261115-006' }),
      })
      const body = await res.json()

      expect(res.status).toBe(200)
      expect(body.success).toBe(true)
      expect(body.data.status).toBe('selesai')
      // Verify DB self-healing persisted status='selesai'
      expect(prisma.transaksi.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'tx-stuck-006' },
          data: expect.objectContaining({ status: 'selesai' }),
        }),
      )
    })
  })

  // ============================================================================
  // M4 + S1 + S2: GET /api/kasir/transaksi?status=terlambat & List vs Stats Consistency
  // ============================================================================
  describe('M4, S1, S2: Dashboard List vs Stats consistency (no take: 2 bug, S1 overdue rule, S2 pickup rule)', () => {
    it('3.1 List (?status=terlambat) and Summary stats agree on 3-item transaction, returned TXN-20261115-006, and unpicked booking', async () => {
      const mockTransactions = [
        // 1. TXN-20261115-006: Returned completely (Jas returned, Sarung unpicked) -> MUST be 'selesai', NOT 'terlambat'
        {
          id: 'tx-returned-006',
          kode: 'TXN-20261115-006',
          penyewaId: 'p1',
          kasirId: 'k1',
          status: 'diambil',
          totalHarga: new Decimal(150000),
          jumlahBayar: new Decimal(150000),
          tglMulai: startDate,
          tglSelesai: pastDueDate,
          tglKembali: null,
          penyewa: { nama: 'AULIA', telepon: '08111', alamat: 'Makassar' },
          kasir: { nama: 'Fida' },
          items: [
            { id: 'i1', jumlah: 1, jumlahDiambil: 1, statusKembali: 'lengkap', produk: { name: 'Jas Jaguar Abu' }, returnConditions: [] },
            { id: 'i2', jumlah: 1, jumlahDiambil: 0, statusKembali: 'belum', produk: { name: 'Sarung Hitam Gold' }, returnConditions: [] },
          ],
          _count: { items: 2 },
        },
        // 2. 3-item transaction: Items 1 & 2 returned lengkap, Item 3 still out & overdue -> MUST be 'terlambat' (proves take: 2 bug is gone!)
        {
          id: 'tx-three-items',
          kode: 'TXN-20261114-009',
          penyewaId: 'p2',
          kasirId: 'k2',
          status: 'diambil',
          totalHarga: new Decimal(425000),
          jumlahBayar: new Decimal(425000),
          tglMulai: startDate,
          tglSelesai: pastDueDate,
          tglKembali: null,
          penyewa: { nama: 'Selfi', telepon: '08222', alamat: 'Makassar' },
          kasir: { nama: 'Salsa' },
          items: [
            { id: 'i3', jumlah: 1, jumlahDiambil: 1, statusKembali: 'lengkap', produk: { name: 'Item 1' }, returnConditions: [] },
            { id: 'i4', jumlah: 1, jumlahDiambil: 1, statusKembali: 'lengkap', produk: { name: 'Item 2' }, returnConditions: [] },
            { id: 'i5', jumlah: 1, jumlahDiambil: 1, statusKembali: 'belum', produk: { name: 'Item 3' }, returnConditions: [] },
          ],
          _count: { items: 3 },
        },
        // 3. S1: Booking NEVER picked up (jumlahDiambil=0) past due -> MUST stay 'active', NOT 'terlambat'
        {
          id: 'tx-unpicked-booking',
          kode: 'TXN-20261110-001',
          penyewaId: 'p3',
          kasirId: 'k3',
          status: 'active',
          totalHarga: new Decimal(300000),
          jumlahBayar: new Decimal(100000),
          tglMulai: startDate,
          tglSelesai: pastDueDate,
          tglKembali: null,
          penyewa: { nama: 'Wirda', telepon: '08333', alamat: 'Makassar' },
          kasir: { nama: 'Naya' },
          items: [
            { id: 'i6', jumlah: 1, jumlahDiambil: 0, statusKembali: 'belum', produk: { name: 'Renda Burgundy' }, returnConditions: [] },
          ],
          _count: { items: 1 },
        },
        // 4. S2: Active with partial pickup (1 of 2 items picked up, future due date) -> MUST be 'diambil'
        {
          id: 'tx-partial-pickup',
          kode: 'TXN-20261119-002',
          penyewaId: 'p4',
          kasirId: 'k3',
          status: 'active',
          totalHarga: new Decimal(250000),
          jumlahBayar: new Decimal(250000),
          tglMulai: new Date(),
          tglSelesai: futureDueDate,
          tglKembali: null,
          penyewa: { nama: 'Dinar', telepon: '08444', alamat: 'Makassar' },
          kasir: { nama: 'Naya' },
          items: [
            { id: 'i7', jumlah: 1, jumlahDiambil: 1, statusKembali: 'belum', produk: { name: 'Tokko Magenta' }, returnConditions: [] },
            { id: 'i8', jumlah: 1, jumlahDiambil: 0, statusKembali: 'belum', produk: { name: 'Sarung Navy' }, returnConditions: [] },
          ],
          _count: { items: 2 },
        },
      ]

      ;(prisma.transaksi.findMany as jest.Mock).mockResolvedValue(mockTransactions)

      const req = createMockRequest(
        'http://localhost:3000/api/kasir/transaksi?page=1&limit=20&status=terlambat',
      )
      const res = await getTransactionList(req)
      const body = await res.json()

      expect(res.status).toBe(200)
      expect(body.success).toBe(true)

      // ONLY the 3-item transaction with unreturned item #3 should be in status=terlambat!
      expect(body.data.data).toHaveLength(1)
      expect(body.data.data[0].kode).toBe('TXN-20261114-009')
      expect(body.data.data[0].status).toBe('terlambat')

      // Verify summary stats match list classification 100%
      expect(body.data.summary).toEqual({
        totalActive: 1, // tx-unpicked-booking
        totalDiambil: 1, // tx-partial-pickup
        totalSelesai: 1, // tx-returned-006 (TXN-20261115-006)
        totalTerlambat: 1, // tx-three-items
        totalCancelled: 0,
      })

      // Verify getTransaksiList Prisma query does NOT truncate items with take: 2
      const firstFindManyCall = (prisma.transaksi.findMany as jest.Mock).mock.calls[0][0]
      expect(firstFindManyCall.select.items.take).toBeUndefined()
    })

    it('3.2 TransaksiService.getTransaksiStats matches getTransaksiList counts exactly', async () => {
      const mockTx = [
        {
          id: '1',
          kode: 'TXN-1',
          status: 'terlambat',
          tglSelesai: pastDueDate,
          items: [{ jumlah: 1, jumlahDiambil: 1, statusKembali: 'lengkap', returnConditions: [] }],
        },
      ]
      ;(prisma.transaksi.findMany as jest.Mock).mockResolvedValue(mockTx)

      const service = new TransaksiService(prisma as never, 'kasir-test-1')
      const stats = await service.getTransaksiStats()

      expect(stats.totalSelesai).toBe(1)
      expect(stats.totalTerlambat).toBe(0)
    })
  })
})
