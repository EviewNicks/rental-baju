/**
 * Unit Tests for useReceiptPrint Hook
 * Receipt PDF is opened directly from the API URL (no blob: URL) so Ctrl+S works.
 */

import { renderHook, act } from '@testing-library/react'
import { useReceiptPrint } from './useReceiptPrint'
import { toast } from 'sonner'

jest.mock('sonner', () => ({
  toast: {
    success: jest.fn(),
    error: jest.fn(),
  },
}))

const mockWindowOpen = jest.fn()
Object.defineProperty(window, 'open', { writable: true, value: mockWindowOpen })

describe('useReceiptPrint', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('initializes with isPrinting false', () => {
    const { result } = renderHook(() => useReceiptPrint())
    expect(result.current.isPrinting).toBe(false)
    expect(result.current.printReceipt).toBeInstanceOf(Function)
  })

  it('opens the API PDF URL directly in a new tab (not a blob URL)', async () => {
    mockWindowOpen.mockReturnValue({})
    const { result } = renderHook(() => useReceiptPrint())

    await act(async () => {
      await result.current.printReceipt('TXN-20251201-002')
    })

    expect(mockWindowOpen).toHaveBeenCalledWith(
      '/api/kasir/receipt/TXN-20251201-002/pdf',
      '_blank',
    )
    expect(mockWindowOpen.mock.calls[0][0]).not.toContain('blob:')
    expect(toast.success).toHaveBeenCalledWith('Struk berhasil dibuat')
    expect(result.current.isPrinting).toBe(false)
  })

  it('shows an error toast when the pop-up is blocked', async () => {
    mockWindowOpen.mockReturnValue(null)
    const { result } = renderHook(() => useReceiptPrint())

    await act(async () => {
      await result.current.printReceipt('TXN-123')
    })

    expect(toast.error).toHaveBeenCalledWith(
      'Pop-up diblokir browser. Izinkan pop-up untuk situs ini lalu coba lagi.',
    )
    expect(toast.success).not.toHaveBeenCalled()
    expect(result.current.isPrinting).toBe(false)
  })

  it('shows an error toast and resets state when window.open throws', async () => {
    const spy = jest.spyOn(console, 'error').mockImplementation()
    mockWindowOpen.mockImplementation(() => {
      throw new Error('boom')
    })
    const { result } = renderHook(() => useReceiptPrint())

    await act(async () => {
      await result.current.printReceipt('TXN-123')
    })

    expect(toast.error).toHaveBeenCalledWith('Gagal membuat struk. Silakan coba lagi.')
    expect(result.current.isPrinting).toBe(false)
    spy.mockRestore()
  })

  it('rejects an empty transaction id without opening a tab', async () => {
    const { result } = renderHook(() => useReceiptPrint())

    await act(async () => {
      await result.current.printReceipt('')
    })

    expect(mockWindowOpen).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith('ID transaksi tidak valid')
  })
})
