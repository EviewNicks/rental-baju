/**
 * Unit & Integration Tests: Return Late Penalty Calculation (Must-Have M1-M4 & Should-Have S1-S2)
 *
 * Verifies:
 * - M1: Uncapped daily rate Rp 20.000 × lateDays × quantity
 * - M2: Accessories in gamis-anak (c7aa86ab-0296-4ca9-a8bb-0d15d10cbca9) & paired sarung are exempt;
 *       standalone sarung / sarung-premium / songket ARE charged late penalty
 * - M3: Multi-condition splits on 1 item do not double-charge late penalty;
 *       pairing items preserve manualPrice & conditionCategory
 * - M4: UnifiedReturnService persists Transaksi.flatLatePenalty & isLateReturn alongside Pembayaran
 */

import { Decimal } from '@prisma/client/runtime/library'
import { PenaltyCalculator } from '@/features/kasir/lib/utils/penaltyCalculator'
import { UnifiedReturnService } from '@/features/kasir/services/returnService'
import { prisma } from '@/lib/prisma'

jest.mock('@/lib/prisma', () => ({
  prisma: {
    $transaction: jest.fn(),
    transaksi: {
      findUnique: jest.fn(),
      update: jest.fn(),
    },
    transaksiItem: {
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

describe('PenaltyCalculator - Single Source of Truth (M1, M2, M3)', () => {
  const dueDate = new Date('2026-11-28T00:00:00.000Z')
  const fourDaysLate = new Date('2026-12-02T10:00:00.000Z')
  const threeDaysLate = new Date('2026-12-01T10:00:00.000Z')
  const twoDaysLate = new Date('2026-11-30T10:00:00.000Z')
  const sameDay = new Date('2026-11-28T14:00:00.000Z') // 22:00 WITA (same local day)

  it('M1+M2: Screenshot case — 1 baju (organza + pairing, 20k/hari) + 1 bando kecil (gamis-anak/aksesoris, 10k/hari), 4 hari terlambat = Rp 120.000', () => {
    const result = PenaltyCalculator.calculateReturnSessionPenalties(
      [
        {
          itemId: 'item-baju',
          productName: 'organsa merah maron',
          categoryName: 'organza',
          categoryType: 'clothing',
          kondisiAwal: JSON.stringify({
            productSizeId: 'size-1',
            linkedSarung: { productSizeId: 'sarung-size-1', quantity: 1 },
          }),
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
        {
          itemId: 'item-bando',
          productName: 'bando kecil',
          categoryId: 'c7aa86ab-0296-4ca9-a8bb-0d15d10cbca9',
          categoryName: 'gamis-anak',
          categoryType: 'clothing',
          kondisiAwal: null,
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
      dueDate,
      fourDaysLate,
    )

    expect(result.isLateReturn).toBe(true)
    expect(result.lateDays).toBe(4)
    expect(result.totalLatePenalty).toBe(120000) // 80k baju + 40k bando
    expect(result.totalConditionPenalty).toBe(0)
    expect(result.totalPenalty).toBe(120000)

    const baju = result.items.find((i) => i.itemId === 'item-baju')!
    const bando = result.items.find((i) => i.itemId === 'item-bando')!
    expect(baju.dailyLateRate).toBe(20000)
    expect(baju.latePenalty).toBe(80000)
    expect(baju.isAccessory).toBe(false)
    expect(bando.dailyLateRate).toBe(10000)
    expect(bando.latePenalty).toBe(40000)
    expect(bando.isAccessory).toBe(true)
    expect(bando.isExemptFromLatePenalty).toBe(false)
  })

  it('M1: 3 unit baju (2 baris: qty 2 + qty 1), 3 hari terlambat = 3 × 3 × 20.000 = Rp 180.000', () => {
    const result = PenaltyCalculator.calculateReturnSessionPenalties(
      [
        {
          itemId: 'item-1',
          productName: 'Jas Jaguar Abu',
          categoryName: 'jas-jaguar',
          conditions: [
            { kondisiAkhir: 'Baik', jumlahKembali: 2, conditionCategory: 'BAIK', manualPrice: 0 },
          ],
        },
        {
          itemId: 'item-2',
          productName: 'Renda Burgundy',
          categoryName: 'renda',
          conditions: [
            { kondisiAkhir: 'Baik', jumlahKembali: 1, conditionCategory: 'BAIK', manualPrice: 0 },
          ],
        },
      ],
      dueDate,
      threeDaysLate,
    )

    expect(result.lateDays).toBe(3)
    expect(result.totalLatePenalty).toBe(180000)
    expect(result.totalPenalty).toBe(180000)
  })

  it('M2: Standalone sarung / sarung-premium / songket TETAP kena denda terlambat, paired sarung bebas', () => {
    const result = PenaltyCalculator.calculateReturnSessionPenalties(
      [
        {
          itemId: 'sarung-standalone',
          productName: 'Sarung Hitam Gold',
          categoryName: 'sarung',
          categoryType: 'accessories_age_based',
          kondisiAwal: JSON.stringify({ productSizeId: 's1', isPairedSarung: false }),
          conditions: [
            { kondisiAkhir: 'Baik', jumlahKembali: 2, conditionCategory: 'BAIK', manualPrice: 0 },
          ],
        },
        {
          itemId: 'songket-standalone',
          productName: 'Songket Silver',
          categoryName: 'songket',
          categoryType: 'accessories_age_based',
          kondisiAwal: null,
          conditions: [
            { kondisiAkhir: 'Baik', jumlahKembali: 1, conditionCategory: 'BAIK', manualPrice: 0 },
          ],
        },
        {
          itemId: 'sarung-paired',
          productName: 'Sarung Pairing Gratis',
          categoryName: 'sarung',
          categoryType: 'accessories_age_based',
          kondisiAwal: JSON.stringify({ productSizeId: 's2', isPairedSarung: true }),
          conditions: [
            { kondisiAkhir: 'Baik', jumlahKembali: 1, conditionCategory: 'BAIK', manualPrice: 0 },
          ],
        },
      ],
      dueDate,
      threeDaysLate,
    )

    // (2 + 1) units × 3 days × 20.000 = 180.000; paired sarung = 0
    expect(result.totalLatePenalty).toBe(180000)
    expect(result.items.find((i) => i.itemId === 'sarung-paired')!.latePenalty).toBe(0)
    expect(result.items.find((i) => i.itemId === 'sarung-paired')!.isExemptFromLatePenalty).toBe(true)
  })

  it('M3: Multi-kondisi pada 1 item (qty 3: 2 BAIK + 1 KOTOR Rp 15.000), 2 hari terlambat — tidak double count', () => {
    const result = PenaltyCalculator.calculateReturnSessionPenalties(
      [
        {
          itemId: 'item-multi',
          productName: 'Tokko Krem',
          categoryName: 'dress',
          conditions: [
            { kondisiAkhir: 'Baik', jumlahKembali: 2, conditionCategory: 'BAIK', manualPrice: 0 },
            {
              kondisiAkhir: 'Kotor noda',
              jumlahKembali: 1,
              conditionCategory: 'KOTOR',
              useManualPricing: true,
              manualPrice: 15000,
            },
          ],
        },
      ],
      dueDate,
      twoDaysLate,
    )

    // 3 units × 2 days × 20.000 = 120.000 + 15.000 condition = 135.000
    expect(result.totalLatePenalty).toBe(120000)
    expect(result.totalConditionPenalty).toBe(15000)
    expect(result.totalPenalty).toBe(135000)
  })

  it('M3: Pairing item dengan kondisi RUSAK_RINGAN tetap menghitung manualPrice + denda terlambat', () => {
    const result = PenaltyCalculator.calculateReturnSessionPenalties(
      [
        {
          itemId: 'jas-pairing',
          productName: 'Jas Jaguar Maroon',
          categoryName: 'jas-jaguar',
          kondisiAwal: JSON.stringify({
            productSizeId: 'jas-1',
            linkedSarung: { productSizeId: 'sarung-1', quantity: 1 },
          }),
          conditions: [
            {
              kondisiAkhir: 'Kancing lepas',
              jumlahKembali: 1,
              conditionCategory: 'RUSAK_RINGAN',
              useManualPricing: true,
              manualPrice: 50000,
            },
          ],
        },
      ],
      dueDate,
      twoDaysLate,
    )

    // 1 × 2 × 20.000 = 40.000 late + 50.000 condition = 90.000
    expect(result.totalLatePenalty).toBe(40000)
    expect(result.totalConditionPenalty).toBe(50000)
    expect(result.totalPenalty).toBe(90000)
  })

  it('M1: Same-day return (H+0) = Rp 0, dan terlambat > 365 hari tidak dibatasi (uncapped)', () => {
    const onTime = PenaltyCalculator.calculateReturnSessionPenalties(
      [
        {
          itemId: 'i1',
          productName: 'Organza',
          categoryName: 'organza',
          conditions: [{ kondisiAkhir: 'Baik', jumlahKembali: 1, conditionCategory: 'BAIK' }],
        },
      ],
      dueDate,
      sameDay,
    )
    expect(onTime.isLateReturn).toBe(false)
    expect(onTime.lateDays).toBe(0)
    expect(onTime.totalPenalty).toBe(0)

    const fourHundredDaysLate = new Date(dueDate.getTime() + 400 * 24 * 60 * 60 * 1000)
    const uncapped = PenaltyCalculator.calculateReturnSessionPenalties(
      [
        {
          itemId: 'i1',
          productName: 'Organza',
          categoryName: 'organza',
          conditions: [{ kondisiAkhir: 'Baik', jumlahKembali: 1, conditionCategory: 'BAIK' }],
        },
      ],
      dueDate,
      fourHundredDaysLate,
    )
    expect(uncapped.lateDays).toBe(400)
    expect(uncapped.totalLatePenalty).toBe(8000000)
  })
})

describe('Integration: UnifiedReturnService persists daily late penalty + Transaksi.flatLatePenalty (M1-M4)', () => {
  const txId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const bajuItemId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const bandoItemId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
  const bajuProdId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
  const bandoProdId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
  const bajuSizeId = 'ffffffff-ffff-4fff-8fff-ffffffffffff'

  beforeEach(() => {
    jest.clearAllMocks()
    ;(prisma.$transaction as jest.Mock).mockImplementation(
      async (cb: (tx: typeof prisma) => Promise<unknown>) => cb(prisma),
    )
  })

  it('M4: Processes 1 organza + 1 bando (4 days late) -> saves Pembayaran=80.000 AND updates Transaksi.flatLatePenalty=80.000 & isLateReturn=true', async () => {
    const dueDate = new Date('2026-11-28T00:00:00.000Z')
    const returnDate = new Date('2026-12-02T12:00:00.000Z')

    const mockTx = {
      id: txId,
      kode: 'TXN-20261125-001',
      status: 'diambil',
      tglMulai: new Date('2026-11-25T00:00:00.000Z'),
      tglSelesai: dueDate,
      sisaBayar: new Decimal(0),
      createdAt: new Date('2026-11-25T00:00:00.000Z'),
      updatedAt: new Date('2026-11-25T00:00:00.000Z'),
      penyewa: { id: 'p1', nama: 'Siti', telepon: '08123', alamat: 'Makassar' },
      items: [
        {
          id: bajuItemId,
          produkId: bajuProdId,
          produk: {
            id: bajuProdId,
            code: 'ORG-01',
            name: 'organsa merah maron',
            modalAwal: new Decimal(300000),
            category: { id: 'cat-organza', name: 'organza', type: 'clothing' },
          },
          jumlah: 1,
          jumlahDiambil: 1,
          hargaSewa: new Decimal(150000),
          durasi: 3,
          subtotal: new Decimal(150000),
          kondisiAwal: JSON.stringify({ productSizeId: bajuSizeId, size: 'M', ageCategory: 'CHILD' }),
          statusKembali: 'belum',
          returnConditions: [],
        },
        {
          id: bandoItemId,
          produkId: bandoProdId,
          produk: {
            id: bandoProdId,
            code: 'BD07',
            name: 'bando kecil',
            modalAwal: new Decimal(50000),
            category: {
              id: 'c7aa86ab-0296-4ca9-a8bb-0d15d10cbca9',
              name: 'gamis-anak',
              type: 'clothing',
            },
          },
          jumlah: 1,
          jumlahDiambil: 1,
          hargaSewa: new Decimal(25000),
          durasi: 3,
          subtotal: new Decimal(25000),
          kondisiAwal: null,
          statusKembali: 'belum',
          returnConditions: [],
        },
      ],
    }

    ;(prisma.transaksi.findUnique as jest.Mock).mockResolvedValue(mockTx)
    ;(prisma.product.findMany as jest.Mock).mockResolvedValue([
      { id: bajuProdId, isActive: true, sizes: [{ originalQuantity: 5, rentedQuantity: 1 }] },
      { id: bandoProdId, isActive: true, sizes: [{ originalQuantity: 5, rentedQuantity: 1 }] },
    ])
    ;(prisma.productSize.findMany as jest.Mock).mockResolvedValue([
      { id: bajuSizeId, size: 'M', productId: bajuProdId },
    ])
    ;(prisma.transaksiItemReturn.findMany as jest.Mock).mockResolvedValue([])
    ;(prisma.transaksiItemReturn.createMany as jest.Mock).mockResolvedValue({ count: 2 })
    ;(prisma.transaksiItem.update as jest.Mock).mockResolvedValue({})
    ;(prisma.productSize.update as jest.Mock).mockResolvedValue({})
    ;(prisma.pembayaran.create as jest.Mock).mockResolvedValue({})
    ;(prisma.transaksi.update as jest.Mock).mockResolvedValue({ ...mockTx, status: 'selesai' })
    ;(prisma.aktivitasTransaksi.create as jest.Mock).mockResolvedValue({})

    const service = new UnifiedReturnService(prisma as never, 'kasir-1')
    const result = await service.processUnifiedReturn(txId, {
      items: [
        {
          itemId: bajuItemId,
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
        {
          itemId: bandoItemId,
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
      tglKembali: returnDate.toISOString(),
    })

    expect(result.success).toBe(true)
    expect(result.penalty).toBe(120000)

    // Verify Pembayaran record receives exact 120.000 (80k baju + 40k bando) AND clean itemPenalties breakdown
    expect(prisma.pembayaran.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          metode: 'penalty',
          jumlah: new Decimal(120000),
          penaltyBreakdown: expect.objectContaining({
            latePenalty: 120000,
            conditionPenalty: 0,
            itemPenalties: expect.arrayContaining([
              expect.objectContaining({
                itemId: bajuItemId,
                latePenalty: 80000,
                conditionPenalty: 0,
                totalPenalty: 80000,
              }),
              expect.objectContaining({
                itemId: bandoItemId,
                latePenalty: 40000,
                conditionPenalty: 0,
                totalPenalty: 40000,
              }),
            ]),
          }),
        }),
      }),
    )

    // Verify Transaksi.flatLatePenalty & isLateReturn are persisted for Dana Kasir
    expect(prisma.transaksi.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: txId },
        data: expect.objectContaining({
          status: 'selesai',
          isLateReturn: true,
          flatLatePenalty: { increment: new Decimal(120000) },
        }),
      }),
    )
  })
})
