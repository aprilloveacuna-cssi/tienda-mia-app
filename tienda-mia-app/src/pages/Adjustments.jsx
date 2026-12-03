import { useEffect, useMemo, useRef, useState } from 'react'
import { Plus, Upload, FileDown, Trash2, Check } from 'lucide-react'
import { supabase } from '../lib/supabaseClient'
import { logActivity } from '../lib/activityLog'
import { resolveProductByCode } from '../lib/productMatch'
import { fetchAllRows } from '../lib/fetchAllRows'
import SlidePanel from '../components/SlidePanel'
import StatusChip from '../components/StatusChip'
import SortableTh from '../components/SortableTh'
import ProductPicker from '../components/ProductPicker'
import SearchBar from '../components/SearchBar'
import { useSort, sortRows } from '../lib/sort'
import { normalizeSearchText } from '../lib/search'
import { productTypeGroup } from '../lib/productType'
import { parseCsv, normalizeHeader, downloadFile } from '../lib/csv'

export default function Adjustments() {
  const [tab, setTab] = useState('adjustments') // 'adjustments' | 'physicalCount' | 'negativeStock'
  const [adjustments, setAdjustments] = useState([])
  const [inventoryCacheMap, setInventoryCacheMap] = useState({})

  const { sortKey: adjSortKey, sortDir: adjSortDir, toggleSort: toggleAdjSort } = useSort('adjustment_date', 'desc')
  function adjSortAccessor(row, key) {
    if (key === 'product') return row.product?.name
    if (key === 'category') return row.product?.category
    if (key === 'batch') return row.batch?.batch_number ?? ''
    if (key === 'change') return Number(row.adjustment_quantity ?? 0)
    return row[key]
  }
  const sortedAdjustments = sortRows(adjustments, adjSortKey, adjSortDir, adjSortAccessor)

  const [search, setSearch] = useState('')
  const searchedAdjustments = search.trim()
    ? sortedAdjustments.filter((a) => {
        const q = normalizeSearchText(search)
        const extraMatch = (extraBarcodesByProduct[a.product_id] ?? []).some((b) => normalizeSearchText(b).includes(q))
        return (
          normalizeSearchText(a.adjustment_number).includes(q) ||
          normalizeSearchText(a.product?.name).includes(q) ||
          normalizeSearchText(a.product?.barcode).includes(q) ||
          normalizeSearchText(a.reason).includes(q) ||
          extraMatch
        )
      })
    : sortedAdjustments
  const [products, setProducts] = useState([])
  const [extraBarcodeMap, setExtraBarcodeMap] = useState({}) // normalizedBarcode -> product_id, for additional barcodes beyond the primary one
  const [extraBarcodesByProduct, setExtraBarcodesByProduct] = useState({}) // product_id -> [barcode, ...], for fuzzy search
  const [adjustmentTypes, setAdjustmentTypes] = useState([])
  const [loading, setLoading] = useState(true)
  const [errorMsg, setErrorMsg] = useState('')

  const [panelOpen, setPanelOpen] = useState(false)
  const [productId, setProductId] = useState('')
  const [level, setLevel] = useState('product') // 'product' | 'batch'
  const [batches, setBatches] = useState([])
  const [batchId, setBatchId] = useState('')
  const [expiryDraft, setExpiryDraft] = useState('')
  const [originalExpiry, setOriginalExpiry] = useState('')
  const [oldValue, setOldValue] = useState(null)
  const [newValue, setNewValue] = useState('')
  const [adjustmentType, setAdjustmentType] = useState('')
  const [reason, setReason] = useState('')
  const [referenceNumber, setReferenceNumber] = useState('')
  const [remarks, setRemarks] = useState('')
  const [saving, setSaving] = useState(false)

  // ---------- Physical Count ----------
  const [physicalCounts, setPhysicalCounts] = useState([])
  const [selectedCount, setSelectedCount] = useState(null) // the open physical_counts row, or null = list view
  const [countLines, setCountLines] = useState([]) // persisted lines for the selected count, joined to products
  const [labelDraft, setLabelDraft] = useState('')
  const [countForm, setCountForm] = useState({ product_id: '', counted_qty: '', expiration_date: '' })
  const [countReason, setCountReason] = useState('')
  const [showOnlyMismatches, setShowOnlyMismatches] = useState(true)
  const [countPosting, setCountPosting] = useState(false)
  const [unlistedPosting, setUnlistedPosting] = useState(false)
  const [showUnlisted, setShowUnlisted] = useState(false)
  const [countError, setCountError] = useState('')
  const [countImportSkipped, setCountImportSkipped] = useState([])
  const [countSearch, setCountSearch] = useState('')
  const countFileInputRef = useRef(null)
  // What posting would do for each product, straight from the database's own
  // preview — the same code that does the posting, so the two can't disagree.
  const [countPlan, setCountPlan] = useState({}) // product_id -> plan
  const [countPlanError, setCountPlanError] = useState('')
  useEffect(() => {
    if (!selectedCount) {
      setCountPlan({})
      return
    }
    let cancelled = false
    supabase.rpc('count_posting_plan', { p_count_id: selectedCount.id }).then(({ data, error }) => {
      if (cancelled) return
      if (error) {
        setCountPlanError(error.message)
        setCountPlan({})
        return
      }
      setCountPlanError('')
      const map = {}
      for (const plan of data ?? []) map[plan.product_id] = plan
      setCountPlan(map)
    })
    return () => {
      cancelled = true
    }
  }, [selectedCount?.id, selectedCount?.count_date, selectedCount?.zero_unlisted, JSON.stringify(selectedCount?.zero_scope ?? null), countLines])

  // ---------- Negative Stock ----------
  const [negativeStockRows, setNegativeStockRows] = useState([]) // [{ product, current_stock, first_negative_date }]
  const [negativeStockLoading, setNegativeStockLoading] = useState(true)
  const [negativeStockError, setNegativeStockError] = useState('')
  const [negDateFrom, setNegDateFrom] = useState('')
  const [negDateTo, setNegDateTo] = useState('')
  const [fixingProductId, setFixingProductId] = useState(null)
  const [fixNewValue, setFixNewValue] = useState('')
  const [fixReason, setFixReason] = useState('')

  async function loadNegativeStock() {
    setNegativeStockLoading(true)
    setNegativeStockError('')
    const { data, error } = await supabase.rpc('get_first_negative_date')
    if (error) {
      setNegativeStockError(error.message)
      setNegativeStockLoading(false)
      return
    }
    const productIds = (data ?? []).map((r) => r.product_id)
    if (productIds.length === 0) {
      setNegativeStockRows([])
      setNegativeStockLoading(false)
      return
    }
    const { data: productsData, error: prodErr } = await supabase
      .from('products')
      .select('id, name, sku, barcode, unit, category, current_cost')
      .in('id', productIds)
    if (prodErr) {
      setNegativeStockError(prodErr.message)
      setNegativeStockLoading(false)
      return
    }
    const productsById = Object.fromEntries((productsData ?? []).map((p) => [p.id, p]))
    const rows = (data ?? [])
      .map((r) => ({
        product: productsById[r.product_id],
        current_stock: Number(r.current_stock),
        first_negative_date: r.first_negative_date,
      }))
      .filter((r) => r.product)
      .sort((a, b) => a.current_stock - b.current_stock)
    setNegativeStockRows(rows)
    setNegativeStockLoading(false)
  }

  function startFix(row) {
    setFixingProductId(row.product.id)
    setFixNewValue('')
    setFixReason('')
  }

  function cancelFix() {
    setFixingProductId(null)
    setFixNewValue('')
    setFixReason('')
  }

  async function saveFix(row) {
    if (fixNewValue === '' || !fixReason.trim()) {
      setNegativeStockError('Enter both a corrected quantity and a reason before saving.')
      return
    }
    const { error } = await supabase.from('adjustments').insert({
      product_id: row.product.id,
      batch_id: null,
      adjustment_type: 'Count Correction',
      reason: fixReason.trim(),
      old_value: row.current_stock,
      new_value: Number(fixNewValue),
    })
    if (error) {
      setNegativeStockError(error.message)
      return
    }
    setFixingProductId(null)
    setFixNewValue('')
    setFixReason('')
    setNegativeStockError('')
    loadNegativeStock()
    loadAdjustments()
    logActivity('Adjustments', 'negative_stock_fixed', `Fixed negative stock for ${row.product.name} (${row.current_stock} → ${Number(fixNewValue)})`, {
      details: { product: row.product.name, old_value: row.current_stock, new_value: Number(fixNewValue) },
    })
  }

  const filteredNegativeStockRows = negativeStockRows.filter(
    (r) =>
      (!negDateFrom || r.first_negative_date >= negDateFrom) &&
      (!negDateTo || r.first_negative_date <= negDateTo)
  )

  async function loadPhysicalCounts() {
    const { data, error } = await fetchAllRows(
      'physical_counts',
      '*, physical_count_lines(id, posted, counted_qty, product:products(current_cost))',
      'updated_at',
      { ascending: false }
    )
    if (!error) setPhysicalCounts(data ?? [])
  }

  async function loadCountLines(countId) {
    const { data, error } = await supabase
      .from('physical_count_lines')
      .select('*, product:products(name, sku, barcode, unit, category, current_cost, product_type, business_unit)')
      .eq('physical_count_id', countId)
      .order('created_at')
    if (!error) setCountLines(data ?? [])
  }

  async function openNewCount() {
    setCountError('')
    const { data, error } = await supabase.from('physical_counts').insert({}).select().single()
    if (error) {
      setCountError(error.message)
      return
    }
    setSelectedCount(data)
    logActivity('Adjustments', 'count_started', `Started physical count ${data.count_number}`, {
      refDate: data.count_date ?? null,
      details: { count_number: data.count_number },
    })
    setLabelDraft('')
    setCountLines([])
    setCountReason('')
    loadInventoryAsOf(data.count_date)
    loadPhysicalCounts()
  }

  async function openExistingCount(count) {
    setSelectedCount(count)
    setLabelDraft(count.label ?? '')
    setCountReason('')
    setCountError('')
    await loadCountLines(count.id)
    loadInventoryAsOf(count.count_date)
  }

  async function saveCountLabel() {
    if (!selectedCount) return
    await supabase.from('physical_counts').update({ label: labelDraft.trim() || null }).eq('id', selectedCount.id)
    loadPhysicalCounts()
  }

  async function saveCountZeroUnlisted(checked) {
    if (!selectedCount) return
    const { error } = await supabase.from('physical_counts').update({ zero_unlisted: checked }).eq('id', selectedCount.id)
    if (error) {
      setCountError(error.message)
      return
    }
    setSelectedCount({ ...selectedCount, zero_unlisted: checked })
    loadPhysicalCounts()
  }

  // types = a list of 'RETAIL' | 'KITCHEN' | 'INGREDIENT', or null for automatic
  async function saveCountScope(types) {
    if (!selectedCount) return
    const { error } = await supabase.from('physical_counts').update({ zero_scope: types }).eq('id', selectedCount.id)
    if (error) {
      setCountError(error.message)
      return
    }
    setSelectedCount({ ...selectedCount, zero_scope: types })
    loadPhysicalCounts()
  }

  function toggleScopeType(type) {
    const next = effectiveScope.includes(type) ? effectiveScope.filter((t) => t !== type) : [...effectiveScope, type]
    saveCountScope(next)
  }

  async function saveCountDate(newDate) {
    if (!selectedCount) return
    await supabase.from('physical_counts').update({ count_date: newDate }).eq('id', selectedCount.id)
    setSelectedCount({ ...selectedCount, count_date: newDate })
    loadInventoryAsOf(newDate)
    loadPhysicalCounts()
  }

  async function markCountCompleted() {
    if (!selectedCount) return
    await supabase.from('physical_counts').update({ status: 'completed' }).eq('id', selectedCount.id)
    setSelectedCount({ ...selectedCount, status: 'completed' })
    loadPhysicalCounts()
    logActivity('Adjustments', 'count_completed', `Completed physical count ${selectedCount.count_number}${selectedCount.label ? ` (${selectedCount.label})` : ''}`, {
      refDate: selectedCount.count_date ?? null,
      details: { count_number: selectedCount.count_number },
    })
  }

  async function touchCountUpdatedAt() {
    if (!selectedCount) return
    await supabase.from('physical_counts').update({ updated_at: new Date().toISOString() }).eq('id', selectedCount.id)
  }

  async function deleteCount(count, e) {
    e.stopPropagation()
    if (!confirm(`Delete ${count.count_number}${count.label ? ` (${count.label})` : ''}? This can't be undone.`)) return
    await supabase.from('physical_counts').delete().eq('id', count.id)
    if (selectedCount?.id === count.id) setSelectedCount(null)
    loadPhysicalCounts()
  }

  async function loadInventoryAsOf(cutoffDate) {
    const { data, error } = await supabase.rpc('get_inventory_as_of', { cutoff_date: cutoffDate })
    if (error) {
      setCountError('Could not load stock as of that date — System Qty may be inaccurate until this is fixed.')
      return
    }
    const map = {}
    for (const row of data ?? []) map[row.product_id] = Number(row.stock)
    setInventoryCacheMap(map)
  }

  async function loadAdjustments() {
    setLoading(true)
    setErrorMsg('')
    const { data, error } = await supabase
      .from('adjustments')
      .select('*, product:products(name, sku, barcode, unit, category), batch:batches(batch_number)')
      .order('created_at', { ascending: false })
    if (error) {
      setErrorMsg('Could not reach Supabase. Check your .env values and that migrations have run.')
    } else {
      setAdjustments(data ?? [])
    }
    setLoading(false)
  }

  async function loadProducts() {
    const { data } = await fetchAllRows('products', 'id, sku, name, unit, barcode, status, current_cost, category', 'name')
    setProducts((data ?? []).filter((p) => p.status === 'active'))
  }

  async function loadExtraBarcodes() {
    const { data, error } = await fetchAllRows('product_barcodes', 'product_id, barcode')
    if (error) {
      setCountError(`Could not load additional barcodes — they won't match until this is fixed: ${error.message}`)
      return
    }
    const map = {}
    const byProduct = {}
    for (const row of data ?? []) {
      map[normalizeSearchText(row.barcode)] = row.product_id
      if (!byProduct[row.product_id]) byProduct[row.product_id] = []
      byProduct[row.product_id].push(row.barcode)
    }
    setExtraBarcodeMap(map)
    setExtraBarcodesByProduct(byProduct)
  }

  async function loadAdjustmentTypes() {
    const { data } = await supabase
      .from('lists')
      .select('value')
      .eq('list_type', 'AdjustmentType')
      .eq('active', true)
      .order('value')
    setAdjustmentTypes((data ?? []).map((r) => r.value))
  }

  useEffect(() => {
    loadAdjustments()
    loadProducts()
    loadExtraBarcodes()
    loadAdjustmentTypes()
    loadPhysicalCounts()
    loadNegativeStock()
  }, [])

  function resetForm() {
    setProductId('')
    setLevel('product')
    setBatches([])
    setBatchId('')
    setOldValue(null)
    setNewValue('')
    setAdjustmentType(adjustmentTypes[0] ?? '')
    setReason('')
    setReferenceNumber('')
    setRemarks('')
    setErrorMsg('')
  }

  function openNew() {
    resetForm()
    setPanelOpen(true)
  }

  async function onProductPick(id) {
    setProductId(id)
    setLevel('product')
    setBatchId('')
    setExpiryDraft('')
    setOriginalExpiry('')
    setNewValue('')

    const { data: cache } = await supabase
      .from('inventory_cache')
      .select('current_stock')
      .eq('product_id', id)
      .maybeSingle()
    setOldValue(cache ? Number(cache.current_stock) : 0)

    const { data: batchRows } = await supabase
      .from('batch_cache')
      .select('*')
      .eq('product_id', id)
      .order('fifo_sequence')
    setBatches(batchRows ?? [])
  }

  function onLevelChange(newLevel) {
    setLevel(newLevel)
    setNewValue('')
    setExpiryDraft('')
    setOriginalExpiry('')
    if (newLevel === 'product') {
      setBatchId('')
      const found = products.find((p) => p.id === productId)
      if (found) onProductPick(productId) // refetch product-level old value
    }
  }

  function onBatchPick(id) {
    setBatchId(id)
    const b = batches.find((x) => x.batch_id === id)
    setOldValue(b ? Number(b.remaining_quantity) : 0)
    setNewValue('')
    setExpiryDraft(b?.expiration_date ?? '')
    setOriginalExpiry(b?.expiration_date ?? '')
  }

  const adjustmentQty = useMemo(() => {
    if (oldValue === null || newValue === '') return null
    return Number(newValue) - oldValue
  }, [oldValue, newValue])

  async function handleSave(e) {
    e.preventDefault()
    if (!productId || newValue === '' || !adjustmentType || !reason.trim()) return
    if (level === 'batch' && !batchId) {
      setErrorMsg('Pick which batch this adjustment applies to, or switch to "Overall product stock".')
      return
    }
    setSaving(true)
    setErrorMsg('')

    const { error } = await supabase.from('adjustments').insert({
      product_id: productId,
      batch_id: level === 'batch' ? batchId : null,
      adjustment_type: adjustmentType,
      reason: reason.trim(),
      reference_number: referenceNumber.trim() || null,
      old_value: oldValue,
      new_value: Number(newValue),
      remarks: remarks.trim() || null,
    })

    if (!error && level === 'batch' && batchId && expiryDraft !== originalExpiry) {
      const newDate = expiryDraft || null
      // batch_cache is a snapshot that only refreshes when a ledger row is
      // written — updating it directly here too, same fix as Inventory's
      // "Edit date," or the screen would keep showing the old date.
      await supabase.from('batches').update({ expiration_date: newDate }).eq('id', batchId)
      await supabase.from('batch_cache').update({ expiration_date: newDate }).eq('batch_id', batchId)
    }

    setSaving(false)
    if (error) {
      setErrorMsg(error.message)
      return
    }
    setPanelOpen(false)
    loadAdjustments()
    const adjProduct = products.find((p) => p.id === productId)
    logActivity('Adjustments', 'adjustment_saved', `${adjustmentType} adjustment for ${adjProduct?.name ?? 'an item'} (${oldValue} → ${Number(newValue)})`, {
      details: { product: adjProduct?.name ?? null, type: adjustmentType, old_value: oldValue, new_value: Number(newValue) },
    })
  }

  const selectedProduct = products.find((p) => p.id === productId)

  // ---------- Physical Count ----------
  async function addCountRow(e) {
    e.preventDefault()
    if (!selectedCount || !countForm.product_id || countForm.counted_qty === '') return
    const p = products.find((x) => x.id === countForm.product_id)
    const newDate = countForm.expiration_date || null
    const addedQty = Number(countForm.counted_qty)

    // A product can appear more than once with different expiration dates —
    // those are genuinely different physical batches and stay separate
    // lines. But the same product with the same date (or no date at all,
    // when expiry isn't being tracked for this count) just means counting
    // it again — a different aisle, a missed shelf, a second pass — so it
    // combines into the existing line's total instead of being blocked or
    // creating a confusing duplicate row.
    const existing = countLines.find((r) => r.product_id === p.id && (r.expiration_date ?? null) === newDate)

    // Once an item has been posted in this count, its total has been reconciled
    // against its batches — adding more lines for it now would be compared
    // against a total that no longer means the same thing.
    if (countLines.some((r) => r.product_id === p.id && r.posted)) {
      setCountError(
        `${p.name} was already posted in this count, so more can't be added to it here. Use Adjustments directly if it needs correcting now.`
      )
      return
    }

    if (existing) {
      const { error } = await supabase
        .from('physical_count_lines')
        .update({ counted_qty: Number(existing.counted_qty) + addedQty })
        .eq('id', existing.id)
      if (error) {
        setCountError(error.message)
        return
      }
    } else {
      const { error } = await supabase.from('physical_count_lines').insert({
        physical_count_id: selectedCount.id,
        product_id: p.id,
        counted_qty: addedQty,
        expiration_date: newDate,
      })
      if (error) {
        setCountError(error.message)
        return
      }
    }
    setCountForm({ product_id: '', counted_qty: '', expiration_date: '' })
    setCountError('')
    await loadCountLines(selectedCount.id)
    touchCountUpdatedAt()
    loadPhysicalCounts()
  }

  async function removeCountRow(lineId) {
    await supabase.from('physical_count_lines').delete().eq('id', lineId)
    await loadCountLines(selectedCount.id)
    touchCountUpdatedAt()
    loadPhysicalCounts()
  }

  function handleDownloadCountTemplate() {
    const headers = ['Barcode', 'Counted Qty', 'Expiration Date']
    const example1 = ['4800123456789', '48', '2026-12-31']
    const example2 = ['4800987654321', '0', '']
    const csv = [headers, example1, example2]
      .map((r) => r.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(','))
      .join('\n')
    downloadFile('physical-count-template.csv', csv, 'text/csv;charset=utf-8;')
  }

  function handleCountImportClick() {
    countFileInputRef.current?.click()
  }

  function handleCountImportFileChange(e) {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file || !selectedCount) return

    const reader = new FileReader()
    reader.onload = async () => {
      try {
        const rows = parseCsv(String(reader.result))
        if (rows.length < 2) {
          setCountError('That file has no data rows.')
          return
        }
        const headerRow = rows[0].map((h) => h.trim())
        const aliases = {
          barcode: 'barcode', sku: 'sku',
          countedqty: 'counted_qty', counted: 'counted_qty', qty: 'counted_qty', quantity: 'counted_qty', actualcount: 'counted_qty',
          expirationdate: 'expiration_date', expiry: 'expiration_date', expdate: 'expiration_date',
        }
        const canonicalKeys = headerRow.map((h) => aliases[normalizeHeader(h)] ?? null)

        // Tracks the running counted_qty for each product+expiration-date
        // combo as rows are processed — a key existing in countLines starts
        // from that line's real DB id and current total; a key seen for the
        // first time in this file starts fresh as a new line. Either way,
        // a second row with the same key adds to the same running total
        // instead of being skipped as a duplicate — see addCountRow for why
        // (counting the same product twice, in a different aisle or a
        // second pass, should combine, not conflict).
        const runningByKey = {}
        for (const r of countLines) {
          const key = `${r.product_id}|${r.expiration_date ?? ''}`
          runningByKey[key] = { id: r.id, counted_qty: Number(r.counted_qty), posted: r.posted, isNew: false }
        }
        const skipped = []

        rows.slice(1).forEach((r, idx) => {
          const rowNum = idx + 2
          if (r.length !== headerRow.length) {
            skipped.push({ rowNum, reason: `Row has ${r.length} columns, expected ${headerRow.length} — likely a stray quote or comma` })
            return
          }
          const obj = {}
          canonicalKeys.forEach((key, i) => {
            if (key) obj[key] = (r[i] ?? '').trim()
          })

          const product = obj.barcode
            ? resolveProductByCode(products, extraBarcodeMap, obj.barcode, normalizeSearchText)
            : obj.sku
              ? products.find((p) => normalizeSearchText(p.sku) === normalizeSearchText(obj.sku))
              : null

          if (!product) {
            skipped.push({ rowNum, reason: obj.barcode || obj.sku ? `No product matches "${obj.barcode || obj.sku}"` : 'Missing barcode/SKU' })
            return
          }
          if (obj.counted_qty === '' || isNaN(Number(obj.counted_qty))) {
            skipped.push({ rowNum, reason: 'Missing or invalid counted quantity' })
            return
          }
          const rowKey = `${product.id}|${obj.expiration_date || ''}`
          const existing = runningByKey[rowKey]

          if (existing?.posted) {
            skipped.push({
              rowNum,
              reason: `${product.name}'s count for this date was already posted as an adjustment — can't combine into it here.`,
            })
            return
          }

          if (existing) {
            existing.counted_qty += Number(obj.counted_qty)
          } else {
            runningByKey[rowKey] = {
              id: null,
              counted_qty: Number(obj.counted_qty),
              posted: false,
              isNew: true,
              product_id: product.id,
              expiration_date: obj.expiration_date || null,
            }
          }
        })

        const newLines = Object.values(runningByKey)
          .filter((l) => l.isNew)
          .map((l) => ({
            physical_count_id: selectedCount.id,
            product_id: l.product_id,
            counted_qty: l.counted_qty,
            expiration_date: l.expiration_date,
          }))
        const updatedLines = countLines.filter((r) => {
          const key = `${r.product_id}|${r.expiration_date ?? ''}`
          return !r.posted && runningByKey[key].counted_qty !== Number(r.counted_qty)
        })

        if (newLines.length > 0) {
          const { error } = await supabase.from('physical_count_lines').insert(newLines)
          if (error) {
            setCountError(error.message)
            return
          }
        }
        for (const r of updatedLines) {
          const key = `${r.product_id}|${r.expiration_date ?? ''}`
          const { error } = await supabase
            .from('physical_count_lines')
            .update({ counted_qty: runningByKey[key].counted_qty })
            .eq('id', r.id)
          if (error) {
            setCountError(error.message)
            return
          }
        }

        setCountImportSkipped(skipped)
        setCountError('')
        logActivity('Adjustments', 'count_imported', `Imported count sheet into ${selectedCount.count_number}: ${newLines.length} new, ${updatedLines.length} updated, ${skipped.length} skipped`, {
          refDate: selectedCount.count_date ?? null,
          details: { count_number: selectedCount.count_number, file: file.name, new_lines: newLines.length, updated: updatedLines.length, skipped: skipped.length },
        })
        await loadCountLines(selectedCount.id)
        touchCountUpdatedAt()
        loadPhysicalCounts()
      } catch {
        setCountError('Could not read that file — make sure it is a CSV, not an .xlsx.')
      }
    }
    reader.readAsText(file)
  }

  // Posting is done by the database, one item at a time, all-or-nothing per
  // item (see migrations 0044 to 0047). All of an item's lines in this count
  // are added up; the item is set to that quantity as of the count date (plus
  // every sale, purchase or other movement dated after it) and its batches are
  // brought in line:
  // shortages come off the OLDEST batch first, extras go onto the MOST RECENT
  // batch with stock. An expiration date typed on a line is only used when the
  // item has no batch with stock at all (starting inventory), where each line
  // becomes its own batch.
  async function applyCountForProduct(productId) {
    return supabase.rpc('apply_count_for_product', {
      p_count_id: selectedCount.id,
      p_product_id: productId,
      p_reason: countReason.trim(),
      p_dry_run: false,
    })
  }

  async function postCountLine(line) {
    if (!countReason.trim()) {
      setCountError('Add a reason before posting — it applies to every adjustment this creates.')
      return
    }
    const { error } = await applyCountForProduct(line.product_id)
    if (error) {
      setCountError(`${line.product?.name}: ${error.message}`)
      return
    }
    setCountError('')
    await loadCountLines(selectedCount.id)
    loadAdjustments()
    loadInventoryAsOf(selectedCount.count_date)
    logActivity('Adjustments', 'count_posted', `Posted count for ${line.product?.name ?? 'an item'} from ${selectedCount.count_number}`, {
      refDate: selectedCount.count_date ?? null,
      details: { count_number: selectedCount.count_number, items: 1 },
    })
  }

  // Sets every item that is not on this count's list to zero (as of the count date, plus
  // whatever moved after it). Separate from "Post all" on purpose: it is the one action
  // that changes items you did not enter.
  async function setUnlistedToZero() {
    if (!countReason.trim()) {
      setCountError('Add a reason before posting — it applies to every adjustment this creates.')
      return
    }
    const toZero = unlistedPlans
    if (toZero.length === 0) return
    if (
      !confirm(
        `Set ${toZero.length} item${toZero.length === 1 ? '' : 's'} that are NOT on this count to zero?\n\nNet change: ${unlistedUnitsChange > 0 ? '+' : ''}${unlistedUnitsChange} units (₱${unlistedValueChange.toFixed(2)} at current cost).\n\nOnly the types this count covers are touched, made-to-order items never are, and archived items stay archived. Look through the list first — an item you simply forgot to add would be zeroed too. This can't be undone from here.`
      )
    ) {
      return
    }
    setUnlistedPosting(true)
    setCountError('')
    const failed = []
    for (const plan of toZero) {
      const { error } = await applyCountForProduct(plan.product_id)
      if (error) failed.push(`${plan.product_name} (${error.message})`)
    }
    setUnlistedPosting(false)
    if (failed.length > 0) setCountError(`Set the rest to zero, but failed for: ${failed.join('; ')}`)
    logActivity('Adjustments', 'count_unlisted_zeroed', `Set ${toZero.length - failed.length} unlisted item${toZero.length - failed.length === 1 ? '' : 's'} to zero from ${selectedCount.count_number}`, {
      refDate: selectedCount.count_date ?? null,
      details: { count_number: selectedCount.count_number, items: toZero.length - failed.length, failed: failed.length },
    })
    await loadCountLines(selectedCount.id)
    loadAdjustments()
    loadInventoryAsOf(selectedCount.count_date)
  }

  async function postAllCountVariances() {
    if (!countReason.trim()) {
      setCountError('Add a reason before posting — it applies to every adjustment this creates.')
      return
    }
    const toPost = Object.values(countPlan).filter((plan) => plan.status === 'planned' && !plan.unlisted)
    if (
      !confirm(
        `Post ${toPost.length} item${toPost.length === 1 ? '' : 's'}? Each item's difference is applied to its batches exactly as shown in the Plan column — shortages come off the oldest batch first, extras go on the most recent batch. This can't be undone from here.`
      )
    ) {
      return
    }
    setCountPosting(true)
    setCountError('')
    const failed = []
    for (const plan of toPost) {
      const { error } = await applyCountForProduct(plan.product_id)
      if (error) failed.push(`${plan.product_name} (${error.message})`)
    }
    setCountPosting(false)
    if (failed.length > 0) setCountError(`Posted the rest, but failed for: ${failed.join('; ')}`)
    logActivity('Adjustments', 'count_posted', `Posted ${toPost.length - failed.length} count adjustment${toPost.length - failed.length === 1 ? '' : 's'} from ${selectedCount.count_number}`, {
      refDate: selectedCount.count_date ?? null,
      details: { count_number: selectedCount.count_number, items: toPost.length - failed.length, failed: failed.length },
    })
    await loadCountLines(selectedCount.id)
    loadAdjustments()
    loadInventoryAsOf(selectedCount.count_date)
  }

  const { sortKey: countSortKey, sortDir: countSortDir, toggleSort: toggleCountSort } = useSort('added', 'desc')
  // An item counted under several lines (e.g. different dates) is ONE count:
  // its lines are added up and compared with the system quantity once. These
  // numbers are the same ones the database uses when posting.
  const countedByProduct = {}
  const linesPerProduct = {}
  const primaryLineByProduct = {} // the line that carries the item's variance, plan and Post button
  const linesOldestFirst = [...countLines].sort(
    (x, y) => String(x.created_at).localeCompare(String(y.created_at)) || String(x.id).localeCompare(String(y.id))
  )
  for (const r of linesOldestFirst) {
    countedByProduct[r.product_id] = (countedByProduct[r.product_id] ?? 0) + Number(r.counted_qty)
    linesPerProduct[r.product_id] = (linesPerProduct[r.product_id] ?? 0) + 1
    const current = primaryLineByProduct[r.product_id]
    // The first line — unless it's already posted and a later one isn't, so
    // the Post button never disappears from an item that still has work left.
    if (!current || (current.posted && !r.posted)) primaryLineByProduct[r.product_id] = r
  }
  function isPrimaryLine(row) {
    return primaryLineByProduct[row.product_id]?.id === row.id
  }
  function rowVariance(row) {
    const plan = countPlan[row.product_id]
    if (!row.posted && plan && plan.variance !== undefined) return Number(plan.variance)
    return (countedByProduct[row.product_id] ?? 0) - (inventoryCacheMap[row.product_id] ?? 0)
  }
  // What the system held for this item on the count date (with any clean-up
  // since included) — taken from the database's own plan for lines still waiting
  // to be posted. A line that is already posted has no plan any more, so it falls
  // back to the plain figure as of the count date.
  function rowSystemQty(row) {
    const plan = countPlan[row.product_id]
    if (!row.posted && plan && plan.system_qty !== undefined && plan.system_qty !== null) return Number(plan.system_qty)
    return inventoryCacheMap[row.product_id] ?? 0
  }
  function describePlanStep(step) {
    const exp = step.expiration_date ? `exp ${step.expiration_date}` : 'no expiry'
    if (step.kind === 'remove_from_batch') return `Remove ${step.quantity} from the batch received ${step.received_date} (${exp}), which holds ${step.batch_remaining}`
    if (step.kind === 'add_to_batch') return `Add ${step.quantity} to the most recent batch, received ${step.received_date} (${exp})`
    if (step.kind === 'new_batch') return `New starting batch of ${step.quantity} (${exp})`
    return `${step.quantity > 0 ? 'Add' : 'Remove'} ${Math.abs(step.quantity)} that sit in no batch`
  }

  function countSortAccessor(row, key) {
    const systemQty = rowSystemQty(row)
    const variance = rowVariance(row)
    if (key === 'added') return new Date(row.created_at).getTime()
    if (key === 'product') return row.product?.name
    if (key === 'category') return row.product?.category
    if (key === 'systemQty') return systemQty
    if (key === 'countedQty') return row.counted_qty
    if (key === 'unitCost') return Number(row.product?.current_cost ?? 0)
    if (key === 'inventoryCost') return Number(row.counted_qty ?? 0) * Number(row.product?.current_cost ?? 0)
    if (key === 'expiration') return row.expiration_date ?? ''
    if (key === 'variance') return Math.abs(variance)
    if (key === 'valueImpact') return variance * Number(row.product?.current_cost ?? 0)
    return row[key]
  }
  const countSearchFiltered = countSearch.trim()
    ? countLines.filter((r) => {
        const q = normalizeSearchText(countSearch)
        const extraMatch = (extraBarcodesByProduct[r.product_id] ?? []).some((b) => normalizeSearchText(b).includes(q))
        return (
          normalizeSearchText(r.product?.name).includes(q) ||
          normalizeSearchText(r.product?.sku).includes(q) ||
          normalizeSearchText(r.product?.barcode).includes(q) ||
          extraMatch
        )
      })
    : countLines
  const visibleCountRows = showOnlyMismatches
    ? countSearchFiltered.filter((r) => rowVariance(r) !== 0)
    : countSearchFiltered
  const sortedCountRows = sortRows(visibleCountRows, countSortKey, countSortDir, countSortAccessor)
  const pendingVarianceCount = Object.values(countPlan).filter((plan) => plan.status === 'planned' && !plan.unlisted).length

  // Items that are NOT on this count's list. In a full count they are set to zero
  // (plus whatever moved after the count date) — shown separately, with their own
  // button, so they can't be zeroed by accident.
  const unlistedPlans = Object.values(countPlan)
    .filter((plan) => plan.unlisted)
    .sort(
      (a, b) =>
        Math.abs(Number(b.variance) * Number(b.unit_cost ?? 0)) - Math.abs(Number(a.variance) * Number(a.unit_cost ?? 0)) ||
        String(a.product_name).localeCompare(String(b.product_name))
    )
  const unlistedUnitsChange = unlistedPlans.reduce((sum, plan) => sum + Number(plan.variance), 0)
  const unlistedValueChange = unlistedPlans.reduce((sum, plan) => sum + Number(plan.variance) * Number(plan.unit_cost ?? 0), 0)
  // The product types this count covers: set by the user, or else the types of what was counted.
  const countedTypes = [...new Set(countLines.map((r) => productTypeGroup(r.product ?? {})))]
  const effectiveScope = selectedCount?.zero_scope ?? countedTypes

  function exportCountCsv() {
    const headers = ['Added', 'Barcode', 'Product', 'Category', 'System Qty (on count date)', 'Counted Qty', 'Cost', 'Inventory Cost', 'Expiration', 'Variance (item total)', 'Value Impact', 'Status', 'Plan']
    const rows = sortedCountRows.map((row) => {
      const systemQty = rowSystemQty(row)
      // Variance and value impact belong to the ITEM, so they're only written
      // on one of its lines — otherwise summing the column would count it twice.
      const primary = isPrimaryLine(row)
      const variance = rowVariance(row)
      const unitCost = Number(row.product?.current_cost ?? 0)
      const inventoryCost = Number(row.counted_qty ?? 0) * unitCost
      const valueImpact = variance * unitCost
      const plan = countPlan[row.product_id]
      return [
        new Date(row.created_at).toLocaleString(),
        row.product?.barcode ?? '',
        row.product?.name ?? '',
        row.product?.category ?? '',
        systemQty,
        row.counted_qty,
        unitCost.toFixed(2),
        inventoryCost.toFixed(2),
        row.expiration_date ?? '',
        primary ? variance : '',
        primary ? valueImpact.toFixed(2) : '',
        row.posted ? 'posted' : variance === 0 ? 'matches' : 'pending',
        primary && !row.posted && plan?.status === 'planned' ? plan.steps.map(describePlanStep).join(' | ') : '',
      ]
    })
    const totalInventoryCost = sortedCountRows.reduce((sum, l) => sum + Number(l.counted_qty ?? 0) * Number(l.product?.current_cost ?? 0), 0)
    const totalRow = ['', '', '', '', '', '', '', totalInventoryCost.toFixed(2), '', '', '', 'TOTAL', '']
    const csv = [headers, ...rows, totalRow]
      .map((r) => r.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(','))
      .join('\n')
    downloadFile(`${selectedCount.count_number}-variance.csv`, csv, 'text/csv;charset=utf-8;')
  }

  return (
    <div>
      <div className="mb-5 flex items-center justify-between">
        <div>
          <h1 className="font-display text-2xl font-semibold">Adjustments</h1>
          <p className="mt-0.5 text-sm text-[var(--color-ink-soft)]">
            Corrects a miscount without touching history — every adjustment writes its own ledger entry, nothing gets edited or deleted.
          </p>
        </div>
        {tab === 'adjustments' && (
          <button
            onClick={openNew}
            className="flex items-center gap-1.5 rounded-md bg-[var(--color-ink)] px-3.5 py-2 text-sm font-medium text-white hover:opacity-90"
          >
            <Plus size={16} />
            New adjustment
          </button>
        )}
      </div>

      <div className="mb-4 flex gap-1 border-b border-[var(--color-line)]">
        {[
          ['adjustments', 'Adjustments'],
          ['physicalCount', 'Physical Count'],
          ['negativeStock', 'Negative Stock'],
        ].map(([key, label]) => (
          <button
            key={key}
            onClick={() => setTab(key)}
            className={`px-3 py-2 text-sm font-medium ${
              tab === key ? 'border-b-2 border-[var(--color-ink)] text-[var(--color-ink)]' : 'text-[var(--color-ink-soft)]'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {errorMsg && !panelOpen && tab === 'adjustments' && (
        <div className="mb-4 rounded-md bg-[var(--color-rust-soft)] px-3.5 py-2.5 text-sm text-[var(--color-rust)]">
          {errorMsg}
        </div>
      )}

      {tab === 'adjustments' && (
        <>
      <SearchBar value={search} onChange={setSearch} placeholder="Search by adjustment #, product, or reason" />

      <div className="overflow-hidden rounded-md border border-[var(--color-line)] bg-[var(--color-paper-raised)]">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-[var(--color-line)] text-xs uppercase tracking-wide text-[var(--color-ink-soft)]">
            <tr>
              <SortableTh label="Adjustment #" sortKey="adjustment_number" activeKey={adjSortKey} activeDir={adjSortDir} onSort={toggleAdjSort} />
              <SortableTh label="Date" sortKey="adjustment_date" activeKey={adjSortKey} activeDir={adjSortDir} onSort={toggleAdjSort} />
              <SortableTh label="Product" sortKey="product" activeKey={adjSortKey} activeDir={adjSortDir} onSort={toggleAdjSort} />
              <SortableTh label="Category" sortKey="category" activeKey={adjSortKey} activeDir={adjSortDir} onSort={toggleAdjSort} />
              <SortableTh label="Batch" sortKey="batch" activeKey={adjSortKey} activeDir={adjSortDir} onSort={toggleAdjSort} />
              <th className="px-4 py-3">Old → New</th>
              <SortableTh label="Change" sortKey="change" activeKey={adjSortKey} activeDir={adjSortDir} onSort={toggleAdjSort} />
              <SortableTh label="Type" sortKey="adjustment_type" activeKey={adjSortKey} activeDir={adjSortDir} onSort={toggleAdjSort} />
              <th className="px-4 py-3">Reason</th>
            </tr>
          </thead>
          <tbody>
            {loading && (
              <tr><td colSpan={9} className="px-4 py-8 text-center text-[var(--color-ink-soft)]">Loading adjustments…</td></tr>
            )}
            {!loading && searchedAdjustments.length === 0 && (
              <tr><td colSpan={9} className="px-4 py-10 text-center text-[var(--color-ink-soft)]">No adjustments yet — good sign, means nothing's needed correcting.</td></tr>
            )}
            {searchedAdjustments.map((a) => {
              const qty = Number(a.adjustment_quantity)
              return (
                <tr key={a.id} className="border-b border-[var(--color-line)] last:border-0">
                  <td className="font-mono px-4 py-3 text-xs text-[var(--color-ink-soft)]">{a.adjustment_number}</td>
                  <td className="px-4 py-3">{a.adjustment_date}</td>
                  <td className="px-4 py-3 font-medium">{a.product?.name}</td>
                  <td className="px-4 py-3 text-[var(--color-ink-soft)]">{a.product?.category || '—'}</td>
                  <td className="font-mono px-4 py-3 text-xs text-[var(--color-ink-soft)]">{a.batch?.batch_number ?? 'Overall'}</td>
                  <td className="px-4 py-3">{Number(a.old_value)} → {Number(a.new_value)}</td>
                  <td className="px-4 py-3">
                    <StatusChip tone={qty > 0 ? 'ok' : qty < 0 ? 'critical' : 'neutral'}>
                      {qty > 0 ? '+' : ''}{qty} {a.product?.unit}
                    </StatusChip>
                  </td>
                  <td className="px-4 py-3 text-[var(--color-ink-soft)]">{a.adjustment_type}</td>
                  <td className="px-4 py-3 text-[var(--color-ink-soft)]">{a.reason}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
        </>
      )}

      {tab === 'physicalCount' && !selectedCount && (
        <div>
          <div className="mb-4 flex items-center justify-between">
            <p className="text-sm text-[var(--color-ink-soft)]">
              Each count is saved as you go, so it's safe to leave and come back — a full store count can take days.
            </p>
            <button
              onClick={openNewCount}
              className="flex items-center gap-1.5 rounded-md bg-[var(--color-ink)] px-3.5 py-2 text-sm font-medium text-white hover:opacity-90"
            >
              <Plus size={16} />
              New count
            </button>
          </div>

          {countError && (
            <div className="mb-4 rounded-md bg-[var(--color-rust-soft)] px-3.5 py-2.5 text-sm text-[var(--color-rust)]">
              {countError}
            </div>
          )}

          <div className="overflow-hidden rounded-md border border-[var(--color-line)] bg-[var(--color-paper-raised)]">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-[var(--color-line)] text-xs uppercase tracking-wide text-[var(--color-ink-soft)]">
                <tr>
                  <th className="px-4 py-3">Count #</th>
                  <th className="px-4 py-3">Label</th>
                  <th className="px-4 py-3">Count date</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3">Items</th>
                  <th className="px-4 py-3">Total Inventory Cost</th>
                  <th className="px-4 py-3">Posted</th>
                  <th className="px-4 py-3">Last updated</th>
                  <th className="px-4 py-3" />
                </tr>
              </thead>
              <tbody>
                {physicalCounts.length === 0 && (
                  <tr><td colSpan={9} className="px-4 py-10 text-center text-[var(--color-ink-soft)]">No physical counts yet — start one when you're ready.</td></tr>
                )}
                {physicalCounts.map((c) => (
                  <tr
                    key={c.id}
                    onClick={() => openExistingCount(c)}
                    className="cursor-pointer border-b border-[var(--color-line)] last:border-0 hover:bg-[var(--color-paper)]"
                  >
                    <td className="font-mono px-4 py-3 text-xs text-[var(--color-ink-soft)]">{c.count_number}</td>
                    <td className="px-4 py-3 font-medium">{c.label || '—'}</td>
                    <td className="px-4 py-3">{c.count_date}</td>
                    <td className="px-4 py-3"><StatusChip tone={c.status === 'completed' ? 'ok' : 'attention'}>{c.status}</StatusChip></td>
                    <td className="px-4 py-3">{(c.physical_count_lines ?? []).length}</td>
                    <td className="px-4 py-3">
                      {(c.physical_count_lines ?? [])
                        .reduce((sum, l) => sum + Number(l.counted_qty ?? 0) * Number(l.product?.current_cost ?? 0), 0)
                        .toFixed(2)}
                    </td>
                    <td className="px-4 py-3">{(c.physical_count_lines ?? []).filter((l) => l.posted).length}</td>
                    <td className="px-4 py-3 text-[var(--color-ink-soft)]">{new Date(c.updated_at).toLocaleString()}</td>
                    <td className="px-4 py-3">
                      <button
                        onClick={(e) => deleteCount(c, e)}
                        aria-label="Delete count"
                        className="rounded-md p-1 text-[var(--color-ink-soft)] hover:bg-[var(--color-line)]"
                      >
                        <Trash2 size={14} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'physicalCount' && selectedCount && (
        <div>
          <button
            onClick={() => setSelectedCount(null)}
            className="mb-4 flex items-center gap-1.5 text-sm font-medium text-[var(--color-ink-soft)] hover:text-[var(--color-ink)]"
          >
            ← Back to all counts
          </button>

          <div className="mb-4 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <h2 className="font-display text-lg font-semibold">{selectedCount.count_number}</h2>
              <StatusChip tone={selectedCount.status === 'completed' ? 'ok' : 'attention'}>{selectedCount.status}</StatusChip>
            </div>
            {selectedCount.status !== 'completed' && (
              <button
                onClick={markCountCompleted}
                className="rounded-md border border-[var(--color-ink)] px-3 py-1.5 text-sm font-medium"
              >
                Mark completed
              </button>
            )}
          </div>

          <div className="mb-4 flex gap-4">
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-[var(--color-ink-soft)]">Label (optional)</span>
              <input
                value={labelDraft}
                onChange={(e) => setLabelDraft(e.target.value)}
                onBlur={saveCountLabel}
                placeholder="e.g. End of July 2026 count"
                className="input max-w-sm"
              />
            </label>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-[var(--color-ink-soft)]">Count date</span>
              <input
                type="date"
                value={selectedCount.count_date}
                onChange={(e) => saveCountDate(e.target.value)}
                className="input"
              />
            </label>
          </div>
          <div className="mb-4 rounded-md border border-[var(--color-line)] bg-[var(--color-paper-raised)] px-3.5 py-3 text-sm">
            <label className="flex items-start gap-2">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={selectedCount.zero_unlisted !== false}
                onChange={(e) => saveCountZeroUnlisted(e.target.checked)}
              />
              <span>
                <span className="font-medium">Full store count</span> — anything not on this list is set to zero
                <span className="block text-xs text-[var(--color-ink-soft)]">
                  A physical count is an overall count, so an item you didn't count wasn't on the shelves. Turn this off
                  for a partial count (a few items, or one section).
                </span>
              </span>
            </label>
            {selectedCount.zero_unlisted !== false && (
              <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 pl-6 text-xs">
                <span className="font-medium text-[var(--color-ink-soft)]">Covers:</span>
                {[['RETAIL', 'Retail'], ['KITCHEN', 'Kitchen'], ['INGREDIENT', 'Ingredients']].map(([key, label]) => (
                  <label key={key} className="flex items-center gap-1.5">
                    <input type="checkbox" checked={effectiveScope.includes(key)} onChange={() => toggleScopeType(key)} />
                    {label}
                  </label>
                ))}
                <span className="text-[var(--color-ink-soft)]">
                  {selectedCount.zero_scope ? '(chosen by you)' : '(the types you counted)'}
                </span>
                {selectedCount.zero_scope && (
                  <button type="button" onClick={() => saveCountScope(null)} className="underline">
                    Back to automatic
                  </button>
                )}
              </div>
            )}
          </div>
          <p className="mb-4 text-xs text-[var(--color-ink-soft)]">
            The count date is the day your quantities were true. Each item is set to hold what you counted on that
            date, plus every sale, purchase and other movement dated after it — so a count typed in weeks later still
            lines up with the sales and purchases you've already recorded. System Qty is what the system held on the
            count date, with any clean-up done since included. If you count and post on the same day, post right after
            counting. In a full store count, items of the covered types that you did not count are set to zero the same
            way (see the red box under the table); made-to-order items are never touched.
          </p>
          <p className="mb-4 text-xs text-[var(--color-ink-soft)]">
            When you post, the item's batches are brought in line in the same move: fewer than the system says comes
            off the oldest batch first, more goes onto the most recent batch, and any units sitting outside a batch are
            moved into one. The Plan column shows exactly what will happen. An expiration date typed here is only used
            when an item has no batch with stock yet (starting inventory).
          </p>
          {countPlanError && (
            <div className="mb-4 rounded-md bg-[var(--color-rust-soft)] px-3.5 py-2.5 text-sm text-[var(--color-rust)]">
              Couldn't work out what posting would do: {countPlanError} (If this mentions a missing function, run migrations 0044 to 0049 in Supabase.)
            </div>
          )}

          {countError && (
            <div className="mb-4 rounded-md bg-[var(--color-rust-soft)] px-3.5 py-2.5 text-sm text-[var(--color-rust)]">
              {countError}
            </div>
          )}

          <div className="mb-5 rounded-md border border-dashed border-[var(--color-line)] p-4">
            <form onSubmit={addCountRow} className="mb-3 grid grid-cols-5 gap-3">
              <div className="col-span-2">
                <span className="mb-1 block text-xs font-medium text-[var(--color-ink-soft)]">Product</span>
                <ProductPicker products={products} value={countForm.product_id} onChange={(id) => setCountForm({ ...countForm, product_id: id })} />
              </div>
              <label className="block">
                <span className="mb-1 block text-xs font-medium text-[var(--color-ink-soft)]">Counted qty</span>
                <input
                  type="number" step="0.001" min="0" required
                  value={countForm.counted_qty}
                  onChange={(e) => setCountForm({ ...countForm, counted_qty: e.target.value })}
                  className="input"
                />
              </label>
              <label className="block">
                <span className="mb-1 block text-xs font-medium text-[var(--color-ink-soft)]">Expiration (starting inventory only)</span>
                <input
                  type="date"
                  value={countForm.expiration_date}
                  onChange={(e) => setCountForm({ ...countForm, expiration_date: e.target.value })}
                  className="input"
                />
              </label>
              <button type="submit" className="flex items-end justify-center gap-1.5 rounded-md bg-[var(--color-ink)] py-2 text-sm font-medium text-white">
                <Plus size={15} />
                Add
              </button>
            </form>

            <div className="flex gap-2">
              <button
                onClick={handleDownloadCountTemplate}
                className="flex items-center gap-1.5 rounded-md border border-[var(--color-line)] px-3.5 py-2 text-sm font-medium hover:bg-[var(--color-paper)]"
              >
                <FileDown size={16} />
                Template
              </button>
              <button
                onClick={handleCountImportClick}
                className="flex items-center gap-1.5 rounded-md border border-[var(--color-line)] px-3.5 py-2 text-sm font-medium hover:bg-[var(--color-paper)]"
              >
                <Upload size={16} />
                Import CSV
              </button>
              <input ref={countFileInputRef} type="file" accept=".csv" onChange={handleCountImportFileChange} className="hidden" />
            </div>
          </div>

          {countImportSkipped.length > 0 && (
            <div className="mb-4">
              <div className="mb-1.5 text-xs font-medium uppercase tracking-wide text-[var(--color-ink-soft)]">
                {countImportSkipped.length} row{countImportSkipped.length === 1 ? '' : 's'} skipped from last import
              </div>
              <div className="max-h-32 space-y-1 overflow-y-auto">
                {countImportSkipped.map((s, i) => (
                  <div key={i} className="rounded-md bg-[var(--color-rust-soft)] px-2.5 py-1.5 text-xs text-[var(--color-rust)]">
                    Row {s.rowNum}: {s.reason}
                  </div>
                ))}
              </div>
            </div>
          )}

          {countLines.length > 0 && (
            <>
              <div className="mb-3 rounded-md border border-[var(--color-line)] bg-[var(--color-paper-raised)] px-4 py-3">
                <div className="text-xs font-medium uppercase tracking-wide text-[var(--color-ink-soft)]">
                  Total Inventory Cost — this count
                </div>
                <div className="mt-0.5 text-lg font-semibold">
                  {countLines
                    .reduce((sum, l) => sum + Number(l.counted_qty ?? 0) * Number(l.product?.current_cost ?? 0), 0)
                    .toFixed(2)}
                </div>
                <p className="mt-0.5 text-xs text-[var(--color-ink-soft)]">
                  Counted quantity × each product's current cost, summed across every line in this count — draft or completed.
                </p>
              </div>

              <SearchBar value={countSearch} onChange={setCountSearch} placeholder="Search this count by product name, SKU, or barcode" />

              <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
                <label className="flex-1 block">
                  <span className="mb-1 block text-xs font-medium text-[var(--color-ink-soft)]">
                    Reason (applies to every adjustment posted below)
                  </span>
                  <input
                    value={countReason}
                    onChange={(e) => setCountReason(e.target.value)}
                    placeholder="e.g. End of July 2026 physical count"
                    className="input"
                  />
                </label>
                <label className="flex items-center gap-1.5 whitespace-nowrap pb-2 text-xs">
                  <input type="checkbox" checked={showOnlyMismatches} onChange={(e) => setShowOnlyMismatches(e.target.checked)} />
                  Show only mismatches
                </label>
                <button
                  onClick={exportCountCsv}
                  disabled={sortedCountRows.length === 0}
                  className="flex items-center gap-1.5 whitespace-nowrap rounded-md border border-[var(--color-line)] px-3.5 py-2 text-sm font-medium hover:bg-[var(--color-paper)] disabled:opacity-50"
                >
                  <FileDown size={16} />
                  Export CSV
                </button>
                <button
                  onClick={postAllCountVariances}
                  disabled={countPosting || pendingVarianceCount === 0}
                  className="whitespace-nowrap rounded-md bg-[var(--color-ink)] px-3.5 py-2 text-sm font-medium text-white disabled:opacity-60"
                >
                  {countPosting ? 'Posting…' : `Post all ${pendingVarianceCount} variance${pendingVarianceCount === 1 ? '' : 's'}`}
                </button>
              </div>

              <div className="overflow-hidden rounded-md border border-[var(--color-line)] bg-[var(--color-paper-raised)]">
                <table className="w-full text-left text-sm">
                  <thead className="border-b border-[var(--color-line)] text-xs uppercase tracking-wide text-[var(--color-ink-soft)]">
                    <tr>
                      <SortableTh label="Added" sortKey="added" activeKey={countSortKey} activeDir={countSortDir} onSort={toggleCountSort} />
                      <SortableTh label="Product" sortKey="product" activeKey={countSortKey} activeDir={countSortDir} onSort={toggleCountSort} />
                      <SortableTh label="Category" sortKey="category" activeKey={countSortKey} activeDir={countSortDir} onSort={toggleCountSort} />
                      <SortableTh label="System Qty (on count date)" sortKey="systemQty" activeKey={countSortKey} activeDir={countSortDir} onSort={toggleCountSort} />
                      <SortableTh label="Counted Qty" sortKey="countedQty" activeKey={countSortKey} activeDir={countSortDir} onSort={toggleCountSort} />
                      <SortableTh label="Cost" sortKey="unitCost" activeKey={countSortKey} activeDir={countSortDir} onSort={toggleCountSort} />
                      <SortableTh label="Inventory Cost" sortKey="inventoryCost" activeKey={countSortKey} activeDir={countSortDir} onSort={toggleCountSort} />
                      <SortableTh label="Expiration" sortKey="expiration" activeKey={countSortKey} activeDir={countSortDir} onSort={toggleCountSort} />
                      <SortableTh label="Variance" sortKey="variance" activeKey={countSortKey} activeDir={countSortDir} onSort={toggleCountSort} />
                      <SortableTh label="Value Impact" sortKey="valueImpact" activeKey={countSortKey} activeDir={countSortDir} onSort={toggleCountSort} />
                      <th className="px-4 py-3">Plan</th>
                      <th className="px-4 py-3" />
                    </tr>
                  </thead>
                  <tbody>
                    {sortedCountRows.length === 0 && (
                      <tr><td colSpan={12} className="px-4 py-10 text-center text-[var(--color-ink-soft)]">
                        {showOnlyMismatches ? 'No mismatches — everything counted matches the system.' : 'Nothing matches this search.'}
                      </td></tr>
                    )}
                    {sortedCountRows.map((row) => {
                      const systemQty = rowSystemQty(row)
                      const primary = isPrimaryLine(row)
                      const variance = rowVariance(row)
                      const valueImpact = variance * Number(row.product?.current_cost ?? 0)
                      const plan = countPlan[row.product_id]
                      const multi = (linesPerProduct[row.product_id] ?? 0) > 1
                      return (
                        <tr key={row.id} className="border-b border-[var(--color-line)] last:border-0">
                          <td className="px-4 py-3 text-[var(--color-ink-soft)]">{new Date(row.created_at).toLocaleString()}</td>
                          <td className="px-4 py-3 font-medium">{row.product?.name}</td>
                          <td className="px-4 py-3 text-[var(--color-ink-soft)]">{row.product?.category || '—'}</td>
                          <td className="px-4 py-3">{systemQty} {row.product?.unit}</td>
                          <td className="px-4 py-3">
                            {row.counted_qty} {row.product?.unit}
                            {multi && primary && (
                              <div className="text-xs text-[var(--color-ink-soft)]">
                                item total {countedByProduct[row.product_id]} (all {linesPerProduct[row.product_id]} lines)
                              </div>
                            )}
                          </td>
                          <td className="px-4 py-3 text-[var(--color-ink-soft)]">{Number(row.product?.current_cost ?? 0).toFixed(2)}</td>
                          <td className="px-4 py-3">{(Number(row.counted_qty ?? 0) * Number(row.product?.current_cost ?? 0)).toFixed(2)}</td>
                          <td className="px-4 py-3 text-[var(--color-ink-soft)]">{row.expiration_date || '—'}</td>
                          <td className="px-4 py-3">
                            {!primary ? (
                              <span className="text-xs text-[var(--color-ink-soft)]" title="This item was counted on more than one line. The lines are added up and compared with the system together — the variance, plan and Post button are on the line that shows the item total.">counted with other line</span>
                            ) : variance === 0 ? (
                              <StatusChip tone="ok">matches</StatusChip>
                            ) : (
                              <StatusChip tone={variance < 0 ? 'critical' : 'attention'}>
                                {variance > 0 ? '+' : ''}{variance} {row.product?.unit}
                              </StatusChip>
                            )}
                          </td>
                          <td className="px-4 py-3">{primary ? valueImpact.toFixed(2) : '—'}</td>
                          <td className="min-w-[16rem] px-4 py-3 text-xs text-[var(--color-ink-soft)]">
                            {!primary || row.posted ? '—' : plan?.status === 'planned' ? (
                              <ul className="space-y-0.5">
                                {plan.steps.map((step, i) => (
                                  <li key={i}>{describePlanStep(step)}</li>
                                ))}
                              </ul>
                            ) : plan?.status === 'matches' ? 'No change' : '…'}
                          </td>
                          <td className="px-4 py-3">
                            <div className="flex gap-1">
                              {row.posted ? (
                                <span className="flex items-center gap-1 text-xs text-[var(--color-herb)]"><Check size={13} /> posted</span>
                              ) : primary && plan?.status === 'planned' ? (
                                <button
                                  onClick={() => postCountLine(row)}
                                  className="rounded-md border border-[var(--color-ink)] px-2 py-1 text-xs font-medium"
                                >
                                  Post
                                </button>
                              ) : null}
                              <button
                                onClick={() => removeCountRow(row.id)}
                                aria-label="Remove"
                                className="rounded-md p-1 text-[var(--color-ink-soft)] hover:bg-[var(--color-line)]"
                              >
                                <Trash2 size={14} />
                              </button>
                            </div>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>

              {selectedCount.zero_unlisted !== false && unlistedPlans.length > 0 && (
                <div className="mt-4 rounded-md border border-[var(--color-rust)] bg-[var(--color-paper-raised)] p-3.5">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <div className="text-sm font-medium text-[var(--color-rust)]">
                        Not on this list — {unlistedPlans.length} item{unlistedPlans.length === 1 ? '' : 's'} will be set to zero
                      </div>
                      <div className="mt-0.5 text-xs text-[var(--color-ink-soft)]">
                        Net {unlistedUnitsChange > 0 ? '+' : ''}
                        {unlistedUnitsChange} units · ₱{unlistedValueChange.toFixed(2)} at current cost. Types covered:{' '}
                        {effectiveScope.map((t) => ({ RETAIL: 'Retail', KITCHEN: 'Kitchen', INGREDIENT: 'Ingredients' })[t]).join(', ')}.
                        Look through this before you do it — an item you haven't added yet would be zeroed too. Items with 0
                        change only have leftover batch quantities cleared.
                      </div>
                    </div>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        onClick={() => setShowUnlisted(!showUnlisted)}
                        className="whitespace-nowrap rounded-md border border-[var(--color-line)] px-3 py-2 text-sm font-medium"
                      >
                        {showUnlisted ? 'Hide list' : 'Show list'}
                      </button>
                      <button
                        type="button"
                        onClick={setUnlistedToZero}
                        disabled={unlistedPosting}
                        className="whitespace-nowrap rounded-md border border-[var(--color-rust)] px-3 py-2 text-sm font-medium text-[var(--color-rust)] disabled:opacity-60"
                      >
                        {unlistedPosting ? 'Setting to zero…' : `Set ${unlistedPlans.length} item${unlistedPlans.length === 1 ? '' : 's'} to zero`}
                      </button>
                    </div>
                  </div>
                  {showUnlisted && (
                    <div className="mt-3 max-h-80 overflow-auto">
                      <table className="w-full text-left text-xs">
                        <thead className="text-[var(--color-ink-soft)]">
                          <tr>
                            <th className="py-1 pr-3">Product</th>
                            <th className="py-1 pr-3">System now</th>
                            <th className="py-1 pr-3">Will become</th>
                            <th className="py-1 pr-3">Change</th>
                            <th className="py-1">Value</th>
                          </tr>
                        </thead>
                        <tbody>
                          {unlistedPlans.map((plan) => (
                            <tr key={plan.product_id} className="border-t border-[var(--color-line)]">
                              <td className="py-1 pr-3">{plan.product_name}</td>
                              <td className="py-1 pr-3">{Number(plan.stock_now)}</td>
                              <td className="py-1 pr-3">{Number(plan.target_qty)}</td>
                              <td className="py-1 pr-3">
                                {Number(plan.variance) === 0 ? 'batches only' : `${Number(plan.variance) > 0 ? '+' : ''}${Number(plan.variance)}`}
                              </td>
                              <td className="py-1">₱{(Number(plan.variance) * Number(plan.unit_cost ?? 0)).toFixed(2)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {tab === 'negativeStock' && (
        <div>
          <p className="mb-4 text-sm text-[var(--color-ink-soft)]">
            Every product currently sitting below zero, with the exact date its running balance first crossed
            negative — computed from the full transaction history, not a guess. Fixing one here posts a single
            adjustment for the whole product, not one per sale line.
          </p>

          <div className="mb-4 flex flex-wrap items-end gap-3">
            <label className="text-sm">
              <span className="mb-1 block text-xs font-medium text-[var(--color-ink-soft)]">Went negative from</span>
              <input type="date" value={negDateFrom} onChange={(e) => setNegDateFrom(e.target.value)} className="input" />
            </label>
            <label className="text-sm">
              <span className="mb-1 block text-xs font-medium text-[var(--color-ink-soft)]">to</span>
              <input type="date" value={negDateTo} onChange={(e) => setNegDateTo(e.target.value)} className="input" />
            </label>
            {(negDateFrom || negDateTo) && (
              <button
                onClick={() => {
                  setNegDateFrom('')
                  setNegDateTo('')
                }}
                className="text-xs text-[var(--color-ink-soft)] underline underline-offset-2"
              >
                Clear dates
              </button>
            )}
          </div>

          {negativeStockError && (
            <div className="mb-4 rounded-md bg-[var(--color-rust-soft)] px-3.5 py-2.5 text-sm text-[var(--color-rust)]">
              {negativeStockError}
            </div>
          )}

          <div className="overflow-hidden rounded-md border border-[var(--color-line)] bg-[var(--color-paper-raised)]">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-[var(--color-line)] text-xs uppercase tracking-wide text-[var(--color-ink-soft)]">
                <tr>
                  <th className="px-4 py-3">Product</th>
                  <th className="px-4 py-3">Category</th>
                  <th className="px-4 py-3">Current stock</th>
                  <th className="px-4 py-3">Went negative on</th>
                  <th className="px-4 py-3" />
                </tr>
              </thead>
              <tbody>
                {negativeStockLoading && (
                  <tr><td colSpan={5} className="px-4 py-10 text-center text-[var(--color-ink-soft)]">Loading…</td></tr>
                )}
                {!negativeStockLoading && filteredNegativeStockRows.length === 0 && (
                  <tr><td colSpan={5} className="px-4 py-10 text-center text-[var(--color-ink-soft)]">
                    {negativeStockRows.length === 0 ? 'Nothing is negative right now.' : 'Nothing went negative in that date range.'}
                  </td></tr>
                )}
                {filteredNegativeStockRows.map((row) => (
                  <tr key={row.product.id} className="border-b border-[var(--color-line)] last:border-0">
                    <td className="px-4 py-3 font-medium">{row.product.name}</td>
                    <td className="px-4 py-3 text-[var(--color-ink-soft)]">{row.product.category || '—'}</td>
                    <td className="px-4 py-3">
                      <StatusChip tone="critical">{row.current_stock} {row.product.unit}</StatusChip>
                    </td>
                    <td className="px-4 py-3">{row.first_negative_date}</td>
                    <td className="px-4 py-3">
                      {fixingProductId === row.product.id ? (
                        <div className="flex items-end gap-2">
                          <label className="block">
                            <span className="mb-1 block text-[10px] font-medium text-[var(--color-ink-soft)]">Actual qty</span>
                            <input
                              type="number" step="0.001"
                              value={fixNewValue}
                              onChange={(e) => setFixNewValue(e.target.value)}
                              className="input w-24 py-1 text-xs"
                            />
                          </label>
                          <label className="block">
                            <span className="mb-1 block text-[10px] font-medium text-[var(--color-ink-soft)]">Reason</span>
                            <input
                              value={fixReason}
                              onChange={(e) => setFixReason(e.target.value)}
                              placeholder="Why was this negative?"
                              className="input w-48 py-1 text-xs"
                            />
                          </label>
                          <button
                            onClick={() => saveFix(row)}
                            className="rounded-md bg-[var(--color-ink)] px-2 py-1 text-xs font-medium text-white"
                          >
                            Save
                          </button>
                          <button
                            onClick={cancelFix}
                            className="rounded-md border border-[var(--color-line)] px-2 py-1 text-xs font-medium"
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <button
                          onClick={() => startFix(row)}
                          className="rounded-md border border-[var(--color-ink)] px-2.5 py-1.5 text-xs font-medium"
                        >
                          Fix
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <SlidePanel open={panelOpen} title="New adjustment" onClose={() => setPanelOpen(false)}>
        {errorMsg && (
          <div className="mb-4 rounded-md bg-[var(--color-rust-soft)] px-3.5 py-2.5 text-sm text-[var(--color-rust)]">
            {errorMsg}
          </div>
        )}
        <form onSubmit={handleSave} className="space-y-4">
          <Field label="Product" required>
            <ProductPicker products={products} value={productId} onChange={onProductPick} />
          </Field>

          {productId && (
            <>
              <Field label="Adjusting">
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => onLevelChange('product')}
                    className={`flex-1 rounded-md border py-2 text-sm ${level === 'product' ? 'border-[var(--color-ink)] bg-[var(--color-ink)] text-white' : 'border-[var(--color-line)]'}`}
                  >
                    Overall product stock
                  </button>
                  <button
                    type="button"
                    onClick={() => onLevelChange('batch')}
                    className={`flex-1 rounded-md border py-2 text-sm ${level === 'batch' ? 'border-[var(--color-ink)] bg-[var(--color-ink)] text-white' : 'border-[var(--color-line)]'}`}
                  >
                    Specific batch
                  </button>
                </div>
              </Field>

              {level === 'batch' && (
                <Field label="Batch" required>
                  <select required value={batchId} onChange={(e) => onBatchPick(e.target.value)} className="input">
                    <option value="">Select a batch…</option>
                    {batches.map((b) => (
                      <option key={b.batch_id} value={b.batch_id}>
                        {b.remaining_quantity} {selectedProduct?.unit} remaining (cost {Number(b.unit_cost).toFixed(2)})
                      </option>
                    ))}
                  </select>
                </Field>
              )}

              {level === 'batch' && batchId && (
                <Field label="Expiration date">
                  <input
                    type="date"
                    value={expiryDraft}
                    onChange={(e) => setExpiryDraft(e.target.value)}
                    className="input"
                  />
                  <p className="mt-1 text-xs text-[var(--color-ink-soft)]">
                    Only changes if you edit it — saved together with the quantity correction below, in one action.
                  </p>
                </Field>
              )}

              <div className="grid grid-cols-2 gap-3">
                <Field label="Current (system) value">
                  <input value={oldValue ?? ''} disabled className="input opacity-70" />
                </Field>
                <Field label="Actual counted value" required>
                  <input
                    type="number" step="0.001" required
                    value={newValue}
                    onChange={(e) => setNewValue(e.target.value)}
                    className="input"
                  />
                </Field>
              </div>

              {adjustmentQty !== null && (
                <div className="rounded-md bg-[var(--color-paper)] px-3 py-2 text-sm">
                  This will record a change of{' '}
                  <span className={adjustmentQty < 0 ? 'font-medium text-[var(--color-rust)]' : 'font-medium text-[var(--color-herb)]'}>
                    {adjustmentQty > 0 ? '+' : ''}{adjustmentQty} {selectedProduct?.unit}
                  </span>
                </div>
              )}

              <Field label="Adjustment type" required>
                <select required value={adjustmentType} onChange={(e) => setAdjustmentType(e.target.value)} className="input">
                  <option value="">Select…</option>
                  {adjustmentTypes.map((t) => (
                    <option key={t} value={t}>{t}</option>
                  ))}
                </select>
              </Field>

              <Field label="Reason" required>
                <input required value={reason} onChange={(e) => setReason(e.target.value)} className="input" placeholder="e.g. Physical count found short" />
              </Field>

              <Field label="Reference number">
                <input value={referenceNumber} onChange={(e) => setReferenceNumber(e.target.value)} className="input" />
              </Field>

              <Field label="Remarks">
                <textarea value={remarks} onChange={(e) => setRemarks(e.target.value)} rows={2} className="input resize-none" />
              </Field>

              <button
                type="submit"
                disabled={saving || newValue === ''}
                className="w-full rounded-md bg-[var(--color-ink)] py-2.5 text-sm font-medium text-white disabled:opacity-60"
              >
                {saving ? 'Saving…' : 'Record adjustment'}
              </button>
            </>
          )}
        </form>
      </SlidePanel>
    </div>
  )
}

function Field({ label, required, children }) {
  return (
    <label className="block">
      <span className="mb-1 block text-xs font-medium text-[var(--color-ink-soft)]">
        {label} {required && <span className="text-[var(--color-rust)]">*</span>}
      </span>
      {children}
    </label>
  )
}
