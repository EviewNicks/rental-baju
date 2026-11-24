import { useState } from 'react'
import { toast } from 'sonner'

interface UseReceiptPrintReturn {
  printReceipt: (transactionId: string) => Promise<void>
  isPrinting: boolean
}

/**
 * Custom hook for opening the receipt PDF in a new browser tab.
 *
 * The PDF is opened directly from the API URL (not a blob: URL) so that:
 * - Ctrl+S saves a proper "struk-<kode>.pdf" file (filename comes from Content-Disposition)
 * - The URL never gets revoked, so saving/printing works at any time while the tab is open
 * - window.open runs synchronously inside the click handler, avoiding pop-up blockers
 */
export function useReceiptPrint(): UseReceiptPrintReturn {
  const [isPrinting, setIsPrinting] = useState(false)

  const printReceipt = async (transactionId: string) => {
    if (!transactionId) {
      toast.error('ID transaksi tidak valid')
      return
    }

    try {
      setIsPrinting(true)

      const url = `/api/kasir/receipt/${encodeURIComponent(transactionId)}/pdf`
      const win = window.open(url, '_blank')

      if (!win) {
        toast.error('Pop-up diblokir browser. Izinkan pop-up untuk situs ini lalu coba lagi.')
        return
      }

      toast.success('Struk berhasil dibuat')
    } catch (error) {
      console.error('Receipt generation error:', {
        transactionId,
        error: error instanceof Error ? error.message : 'Unknown error',
        timestamp: new Date().toISOString(),
      })
      toast.error('Gagal membuat struk. Silakan coba lagi.')
    } finally {
      setIsPrinting(false)
    }
  }

  return { printReceipt, isPrinting }
}
