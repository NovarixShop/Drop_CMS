'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import * as XLSX from 'xlsx';
import { api, getErrorMessage } from '@/lib/api';
import Sidebar from '@/components/Sidebar';
import {
  FileSpreadsheet,
  UploadCloud,
  Download,
  CheckCircle2,
  XCircle,
  AlertTriangle,
  Loader2,
  Trash2,
  ArrowRight,
  PackageCheck,
} from 'lucide-react';
import { toast } from 'sonner';

interface CategoryTreeNode {
  _id: string;
  name: string;
  slug: string;
  children?: CategoryTreeNode[];
}

interface FlatCategory {
  _id: string;
  name: string;
  slug: string;
  parentName?: string;
}

const EXCEL_HEADERS = [
  'Product ID',
  'Title',
  'Body (HTML)',
  'Vendor',
  'Product Category',
  'Variant SKU',
  'Quantity',
  'Price',
  'Compare Price',
  'HSN Code',
  'GST %',
  'weight(g)',
  'length(cm)',
  'width (cm)',
  'height(cm)',
  'seo url',
  'Image 1',
  'Image 2',
  'Image 3',
  'Image 4',
  'Image 5',
  'Closure Type',
  'Color',
  'Gender',
  'Handle Type',
  'Inner Material',
  'Material',
  'Package Contains',
  'Pattern',
  'Pockets',
  'Strap Type',
  'Type',
  'Upper Material',
] as const;

type RowUploadStatus = 'pending' | 'uploading' | 'success' | 'error';

interface ParsedProductRow {
  rowKey: string;
  sourceRowNumbers: number[];
  productId: string;
  sku: string;
  name: string;
  description: string;
  categoryName: string;
  price: number;
  compareAtPrice: number | null;
  stock: number;
  tax: number;
  images: string[];
  colors: string[];
  validationError?: string;
  status: RowUploadStatus;
  uploadError?: string;
}

const normalizeHeader = (key: string): string =>
  key.toLowerCase().replace(/[^a-z0-9]/g, '');

const stripHtml = (html: string): string => {
  if (!html) return '';
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
};

const parseNumber = (raw: unknown): number => {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : NaN;
  if (typeof raw === 'string') {
    const cleaned = raw.replace(/[₹,\s]/g, '').trim();
    if (!cleaned) return NaN;
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : NaN;
  }
  return NaN;
};

const isHttpUrl = (val: string): boolean => {
  try {
    const u = new URL(val.trim());
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
};

const flattenTree = (nodes: CategoryTreeNode[], parentName?: string): FlatCategory[] => {
  const result: FlatCategory[] = [];
  for (const node of nodes) {
    result.push({ _id: node._id, name: node.name, slug: node.slug, parentName });
    if (node.children && node.children.length > 0) {
      result.push(...flattenTree(node.children, node.name));
    }
  }
  return result;
};

export default function BulkImportPage() {
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [categories, setCategories] = useState<FlatCategory[]>([]);
  const [fallbackCategoryId, setFallbackCategoryId] = useState('');
  const [autoCreateCategories, setAutoCreateCategories] = useState(true);
  const [mergeByProductId, setMergeByProductId] = useState(true);
  const [addGstOnTop, setAddGstOnTop] = useState(false);

  const [fileName, setFileName] = useState('');
  const [rawRecords, setRawRecords] = useState<Record<string, unknown>[]>([]);
  const [rows, setRows] = useState<ParsedProductRow[]>([]);
  const [isImporting, setIsImporting] = useState(false);
  const [progress, setProgress] = useState({ done: 0, total: 0 });

  const loadCategories = async () => {
    try {
      const res = await api.get('/categories');
      const list: CategoryTreeNode[] = res.data.data?.categories || res.data.data || [];
      const flat = flattenTree(list);
      setCategories(flat);
      if (flat.length > 0 && !fallbackCategoryId) {
        setFallbackCategoryId(flat[0]._id);
      }
    } catch (err) {
      console.error('Failed to load categories', err);
    }
  };

  useEffect(() => {
    loadCategories();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Build parsed preview rows whenever rawRecords or merge/tax options change
  useEffect(() => {
    if (rawRecords.length === 0) {
      setRows([]);
      return;
    }

    const getField = (normRow: Record<string, string>, targetHeader: string): string => {
      return (normRow[normalizeHeader(targetHeader)] || '').trim();
    };

    const parsed: ParsedProductRow[] = [];
    const groupedById = new Map<string, ParsedProductRow>();

    rawRecords.forEach((record, index) => {
      const normRow: Record<string, string> = {};
      for (const [k, v] of Object.entries(record)) {
        normRow[normalizeHeader(k)] = v === null || v === undefined ? '' : String(v).trim();
      }

      const productId = getField(normRow, 'Product ID');
      const rawTitle = getField(normRow, 'Title');
      const rawBody = getField(normRow, 'Body (HTML)');
      const vendor = getField(normRow, 'Vendor');
      const categoryName = getField(normRow, 'Product Category');
      const sku = getField(normRow, 'Variant SKU');
      const qtyNum = parseNumber(getField(normRow, 'Quantity'));
      const priceNum = parseNumber(getField(normRow, 'Price'));
      const compareNum = parseNumber(getField(normRow, 'Compare Price'));
      const gstNum = parseNumber(getField(normRow, 'GST %'));

      // Collect Image 1..5
      const imgs: string[] = [];
      for (let i = 1; i <= 5; i++) {
        const imgUrl = getField(normRow, `Image ${i}`);
        if (imgUrl && isHttpUrl(imgUrl) && !imgs.includes(imgUrl)) {
          imgs.push(imgUrl);
        }
      }

      // Colors
      const colorRaw = getField(normRow, 'Color');
      const colors = colorRaw
        ? colorRaw
            .split(/[,/|]+/)
            .map((c) => c.trim())
            .filter(Boolean)
        : [];

      // Extra product attributes appended cleanly to description
      const attrEntries: Array<[string, string]> = [
        ['Vendor', vendor],
        ['SKU', sku],
        ['Type', getField(normRow, 'Type')],
        ['Gender', getField(normRow, 'Gender')],
        ['Material', getField(normRow, 'Material')],
        ['Upper Material', getField(normRow, 'Upper Material')],
        ['Inner Material', getField(normRow, 'Inner Material')],
        ['Pattern', getField(normRow, 'Pattern')],
        ['Closure Type', getField(normRow, 'Closure Type')],
        ['Handle Type', getField(normRow, 'Handle Type')],
        ['Strap Type', getField(normRow, 'Strap Type')],
        ['Pockets', getField(normRow, 'Pockets')],
        ['Package Contains', getField(normRow, 'Package Contains')],
        ['HSN Code', getField(normRow, 'HSN Code')],
      ];
      const weightG = getField(normRow, 'weight(g)');
      if (weightG) attrEntries.push(['Weight', `${weightG}g`]);
      const l = getField(normRow, 'length(cm)');
      const w = getField(normRow, 'width (cm)');
      const h = getField(normRow, 'height(cm)');
      if (l || w || h) attrEntries.push(['Dimensions', `${l || '-'} × ${w || '-'} × ${h || '-'} cm`]);

      const specsLines = attrEntries
        .filter(([, val]) => Boolean(val))
        .map(([label, val]) => `${label}: ${val}`);

      const cleanBody = stripHtml(rawBody);
      let fullDescription = cleanBody || rawTitle;
      if (specsLines.length > 0) {
        const specBlock = `\n\nSpecifications:\n${specsLines.join(' • ')}`;
        if (fullDescription.length + specBlock.length <= 2000) {
          fullDescription += specBlock;
        }
      }
      if (fullDescription.length < 10 && rawTitle) {
        fullDescription = `${rawTitle} — Premium quality product.`;
      }
      if (fullDescription.length > 2000) {
        fullDescription = fullDescription.slice(0, 1997) + '...';
      }

      const name = rawTitle.length > 100 ? rawTitle.slice(0, 97) + '...' : rawTitle;
      const stock = Number.isFinite(qtyNum) && qtyNum >= 0 ? Math.floor(qtyNum) : 0;
      const price = Number.isFinite(priceNum) && priceNum > 0 ? priceNum : 0;
      const compareAtPrice =
        Number.isFinite(compareNum) && compareNum > price && compareNum > 0 ? compareNum : null;
      const tax =
        addGstOnTop && Number.isFinite(gstNum) && gstNum > 0 && price > 0
          ? Math.round(((price * gstNum) / 100) * 100) / 100
          : 0;

      const rowNum = index + 2; // Excel row number (header = 1)

      if (mergeByProductId && productId && groupedById.has(productId)) {
        const existing = groupedById.get(productId)!;
        existing.sourceRowNumbers.push(rowNum);
        existing.stock += stock;
        for (const c of colors) {
          if (!existing.colors.includes(c)) existing.colors.push(c);
        }
        for (const img of imgs) {
          if (!existing.images.includes(img) && existing.images.length < 10) {
            existing.images.push(img);
          }
        }
        return;
      }

      let validationError: string | undefined;
      if (!name || name.length < 2) {
        validationError = 'Missing or too short Title';
      } else if (price <= 0) {
        validationError = 'Price must be greater than 0';
      }

      const item: ParsedProductRow = {
        rowKey: `${productId || 'row'}-${index}`,
        sourceRowNumbers: [rowNum],
        productId,
        sku,
        name,
        description: fullDescription,
        categoryName,
        price,
        compareAtPrice,
        stock,
        tax,
        images: imgs,
        colors,
        validationError,
        status: 'pending',
      };

      if (mergeByProductId && productId) {
        groupedById.set(productId, item);
      }
      parsed.push(item);
    });

    setRows(parsed);
  }, [rawRecords, mergeByProductId, addGstOnTop]);

  const handleFileSelected = async (file: File) => {
    try {
      const buffer = await file.arrayBuffer();
      const workbook = XLSX.read(buffer, { type: 'array' });
      const firstSheetName = workbook.SheetNames[0];
      if (!firstSheetName) {
        toast.error('The uploaded workbook has no sheets.');
        return;
      }
      const sheet = workbook.Sheets[firstSheetName];
      const json = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: '' });
      if (json.length === 0) {
        toast.error('The Excel sheet is empty.');
        return;
      }
      setFileName(file.name);
      setRawRecords(json);
      toast.success(`Loaded ${json.length} row(s) from ${file.name}`);
    } catch (err) {
      toast.error(getErrorMessage(err, 'Failed to read Excel file. Make sure it is a valid .xlsx, .xls, or .csv file.'));
    }
  };

  const downloadSampleTemplate = () => {
    const sampleRow: Record<string, string | number> = {
      'Product ID': 'NVX-1001',
      Title: 'Classic Leather Crossbody Bag',
      'Body (HTML)': '<p>Handcrafted everyday crossbody bag with adjustable strap and zip pockets.</p>',
      Vendor: 'Novarix Studio',
      'Product Category': 'Accessories > Bags',
      'Variant SKU': 'NVX-BAG-BLK-01',
      Quantity: 25,
      Price: 1499,
      'Compare Price': 2499,
      'HSN Code': '42022190',
      'GST %': 18,
      'weight(g)': 450,
      'length(cm)': 24,
      'width (cm)': 8,
      'height(cm)': 16,
      'seo url': 'classic-leather-crossbody-bag',
      'Image 1': 'https://images.unsplash.com/photo-1548036328-c9fa89d128fa?w=800',
      'Image 2': '',
      'Image 3': '',
      'Image 4': '',
      'Image 5': '',
      'Closure Type': 'Zipper',
      Color: 'Black, Tan',
      Gender: 'Unisex',
      'Handle Type': 'Adjustable Strap',
      'Inner Material': 'Polyester Lining',
      Material: 'Faux Leather',
      'Package Contains': '1 Crossbody Bag',
      Pattern: 'Solid',
      Pockets: '2 Main + 1 Zip Pocket',
      'Strap Type': 'Detachable',
      Type: 'Crossbody',
      'Upper Material': 'Vegan Leather',
    };

    const ws = XLSX.utils.json_to_sheet([sampleRow], { header: [...EXCEL_HEADERS] });
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Products');
    XLSX.writeFile(wb, 'novarix_bulk_products_template.xlsx');
    toast.success('Sample Excel template downloaded!');
  };

  // Match category string (supports "Parent > Subcategory" or direct category name)
  const findCategoryId = (categoryStr: string, catalogCats: FlatCategory[]): string | null => {
    if (!categoryStr) return null;
    const parts = categoryStr
      .split(/[>/|]+/)
      .map((p) => p.trim())
      .filter(Boolean);
    const leaf = (parts[parts.length - 1] || categoryStr).toLowerCase();
    const exact = catalogCats.find(
      (c) => c.name.toLowerCase() === leaf || c.slug.toLowerCase() === leaf
    );
    if (exact) return exact._id;
    const fullLower = categoryStr.trim().toLowerCase();
    const byFull = catalogCats.find(
      (c) => c.name.toLowerCase() === fullLower || c.slug.toLowerCase() === fullLower
    );
    return byFull ? byFull._id : null;
  };

  const resolveOrCreateCategories = async (
    rowsToUpload: ParsedProductRow[]
  ): Promise<Map<string, string>> => {
    const resolvedMap = new Map<string, string>();
    const workingCats = [...categories];

    const uniqueCategoryNames = Array.from(
      new Set(rowsToUpload.map((r) => r.categoryName.trim()).filter(Boolean))
    );

    for (const rawName of uniqueCategoryNames) {
      const existingId = findCategoryId(rawName, workingCats);
      if (existingId) {
        resolvedMap.set(rawName, existingId);
        continue;
      }

      if (!autoCreateCategories) continue;

      const parts = rawName
        .split(/[>/|]+/)
        .map((p) => p.trim())
        .filter(Boolean);

      let parentId: string | null = null;
      for (const part of parts) {
        const found = findCategoryId(part, workingCats);
        if (found) {
          parentId = found;
        } else {
          try {
            const res: { data: { data?: { category?: CategoryTreeNode } } } = await api.post('/categories', {
              name: part,
              parentCategory: parentId,
            });
            const created = res.data.data?.category;
            if (created?._id) {
              workingCats.push({
                _id: created._id,
                name: created.name,
                slug: created.slug,
              });
              parentId = created._id;
            }
          } catch {
            // If creation raced or failed, reload categories and try matching again
            const catRes = await api.get('/categories');
            const refreshed = flattenTree(catRes.data.data?.categories || catRes.data.data || []);
            const retryId = findCategoryId(part, refreshed);
            if (retryId) parentId = retryId;
          }
        }
      }

      if (parentId) {
        resolvedMap.set(rawName, parentId);
      }
    }

    setCategories(workingCats);
    return resolvedMap;
  };

  const validRows = useMemo(() => rows.filter((r) => !r.validationError), [rows]);
  const uploadedCount = useMemo(() => rows.filter((r) => r.status === 'success').length, [rows]);
  const failedCount = useMemo(() => rows.filter((r) => r.status === 'error').length, [rows]);

  const handleBulkUpload = async () => {
    const candidates = rows.filter((r) => !r.validationError && r.status !== 'success');
    if (candidates.length === 0) {
      toast.error('No valid products to upload.');
      return;
    }

    setIsImporting(true);
    setProgress({ done: 0, total: candidates.length });

    try {
      const catMap = await resolveOrCreateCategories(candidates);
      let completed = 0;
      let successes = 0;
      let failures = 0;

      // Upload in batches of 3 for speed without overwhelming the API gateway
      const BATCH_SIZE = 3;
      for (let i = 0; i < candidates.length; i += BATCH_SIZE) {
        const batch = candidates.slice(i, i + BATCH_SIZE);

        setRows((prev) =>
          prev.map((r) =>
            batch.some((b) => b.rowKey === r.rowKey) ? { ...r, status: 'uploading', uploadError: undefined } : r
          )
        );

        await Promise.all(
          batch.map(async (row) => {
            const categoryId =
              (row.categoryName && catMap.get(row.categoryName.trim())) || fallbackCategoryId;

            if (!categoryId) {
              failures++;
              completed++;
              setProgress({ done: completed, total: candidates.length });
              setRows((prev) =>
                prev.map((r) =>
                  r.rowKey === row.rowKey
                    ? { ...r, status: 'error', uploadError: 'No matching category and no fallback selected.' }
                    : r
                )
              );
              return;
            }

            try {
              await api.post('/products', {
                name: row.name,
                description: row.description,
                price: row.price,
                compareAtPrice: row.compareAtPrice,
                category: categoryId,
                images: row.images,
                stock: row.stock,
                lowStockThreshold: 5,
                tax: row.tax,
                shippingCost: 0,
                isCodAvailable: true,
                sizes: [],
                colors: row.colors,
              });
              successes++;
              completed++;
              setProgress({ done: completed, total: candidates.length });
              setRows((prev) =>
                prev.map((r) => (r.rowKey === row.rowKey ? { ...r, status: 'success' } : r))
              );
            } catch (err) {
              failures++;
              completed++;
              setProgress({ done: completed, total: candidates.length });
              const errMsg = getErrorMessage(err, 'Failed to create product');
              setRows((prev) =>
                prev.map((r) =>
                  r.rowKey === row.rowKey ? { ...r, status: 'error', uploadError: errMsg } : r
                )
              );
            }
          })
        );
      }

      if (failures === 0) {
        toast.success(`Successfully uploaded all ${successes} product(s)!`);
      } else {
        toast.warning(`Uploaded ${successes} product(s), ${failures} failed. Check error messages below.`);
      }
    } finally {
      setIsImporting(false);
    }
  };

  return (
    <div className="flex min-h-screen bg-slate-950 text-slate-100">
      <Sidebar />

      <main className="flex-1 p-8 overflow-y-auto space-y-6">
        {/* Header */}
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="p-2.5 rounded-xl bg-indigo-500/10 text-indigo-400 border border-indigo-500/20">
              <FileSpreadsheet className="w-6 h-6" />
            </div>
            <div>
              <h1 className="text-2xl font-bold text-white tracking-tight">Bulk Product Import</h1>
              <p className="text-sm text-slate-400">
                Upload multiple products in a single click from an Excel (.xlsx / .xls / .csv) sheet.
              </p>
            </div>
          </div>

          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={downloadSampleTemplate}
              className="px-4 py-2.5 bg-slate-900 hover:bg-slate-800 border border-slate-800 text-slate-200 rounded-xl text-sm font-medium inline-flex items-center gap-2 transition-colors cursor-pointer"
            >
              <Download className="w-4 h-4 text-indigo-400" />
              <span>Download Excel Template</span>
            </button>

            <Link
              href="/products"
              className="px-4 py-2.5 bg-slate-900 hover:bg-slate-800 border border-slate-800 text-slate-300 rounded-xl text-sm font-medium inline-flex items-center gap-2 transition-colors"
            >
              <span>View Products</span>
              <ArrowRight className="w-4 h-4" />
            </Link>
          </div>
        </div>

        {/* Upload Zone & Settings */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <div
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              const file = e.dataTransfer.files?.[0];
              if (file) handleFileSelected(file);
            }}
            className="lg:col-span-7 bg-slate-900/80 border-2 border-dashed border-slate-800 hover:border-indigo-500/60 rounded-2xl p-8 flex flex-col items-center justify-center text-center transition-colors"
          >
            <div className="w-14 h-14 rounded-2xl bg-indigo-500/10 border border-indigo-500/20 text-indigo-400 flex items-center justify-center mb-4">
              <UploadCloud className="w-7 h-7" />
            </div>
            <h2 className="text-base font-semibold text-white mb-1">
              {fileName ? `Loaded: ${fileName}` : 'Drop your Excel file here'}
            </h2>
            <p className="text-xs text-slate-400 max-w-md mb-5">
              Supports <code className="text-slate-300">.xlsx</code>, <code className="text-slate-300">.xls</code>, and{' '}
              <code className="text-slate-300">.csv</code> with columns: Product ID, Title, Body (HTML), Vendor, Product Category, Quantity, Price, Compare Price, Image 1–5, Color, Material, etc.
            </p>
            <input
              ref={fileInputRef}
              type="file"
              accept=".xlsx,.xls,.csv"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) handleFileSelected(file);
                e.target.value = '';
              }}
            />
            <div className="flex items-center gap-3">
              <button
                type="button"
                disabled={isImporting}
                onClick={() => fileInputRef.current?.click()}
                className="px-5 py-2.5 bg-indigo-600 hover:bg-indigo-500 text-white rounded-xl text-sm font-semibold transition-all shadow-lg shadow-indigo-600/20 cursor-pointer disabled:opacity-50"
              >
                {fileName ? 'Choose Another File' : 'Select Excel File'}
              </button>
              {rows.length > 0 && !isImporting && (
                <button
                  type="button"
                  onClick={() => {
                    setFileName('');
                    setRawRecords([]);
                    setRows([]);
                  }}
                  className="px-4 py-2.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-xl text-sm font-medium inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <Trash2 className="w-4 h-4 text-rose-400" />
                  <span>Clear</span>
                </button>
              )}
            </div>
          </div>

          <div className="lg:col-span-5 bg-slate-900/80 border border-slate-800 rounded-2xl p-6 space-y-4">
            <h2 className="text-sm font-semibold text-white uppercase tracking-wider border-b border-slate-800 pb-3">
              Import Options
            </h2>

            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1.5">
                Fallback Category (when Product Category is blank)
              </label>
              <select
                value={fallbackCategoryId}
                onChange={(e) => setFallbackCategoryId(e.target.value)}
                className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2 text-sm text-slate-200 focus:outline-none focus:border-indigo-500"
              >
                <option value="">Select fallback category</option>
                {categories.map((c) => (
                  <option key={c._id} value={c._id}>
                    {c.parentName ? `${c.parentName} › ${c.name}` : c.name}
                  </option>
                ))}
              </select>
            </div>

            <label className="flex items-start gap-3 text-xs text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={autoCreateCategories}
                onChange={(e) => setAutoCreateCategories(e.target.checked)}
                className="mt-0.5 accent-indigo-500"
              />
              <span>
                <strong className="text-white block">Auto-create missing categories</strong>
                Automatically creates any new category or subcategory (e.g. <code className="text-indigo-300">Bags &gt; Tote</code>) found in the sheet.
              </span>
            </label>

            <label className="flex items-start gap-3 text-xs text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={mergeByProductId}
                onChange={(e) => setMergeByProductId(e.target.checked)}
                className="mt-0.5 accent-indigo-500"
              />
              <span>
                <strong className="text-white block">Merge rows with same Product ID</strong>
                Combines variant colors, images, and stock when multiple rows share one Product ID.
              </span>
            </label>

            <label className="flex items-start gap-3 text-xs text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={addGstOnTop}
                onChange={(e) => setAddGstOnTop(e.target.checked)}
                className="mt-0.5 accent-indigo-500"
              />
              <span>
                <strong className="text-white block">Add GST % on top of Price</strong>
                Leave unchecked if your Excel Price is already GST-inclusive.
              </span>
            </label>
          </div>
        </div>

        {/* Action Bar & Progress */}
        {rows.length > 0 && (
          <div className="bg-slate-900 border border-slate-800 rounded-2xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="flex flex-wrap items-center gap-4 text-xs">
              <span className="px-3 py-1.5 rounded-lg bg-slate-800 text-slate-200 font-semibold">
                Total Products: {rows.length}
              </span>
              <span className="px-3 py-1.5 rounded-lg bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 font-semibold">
                Valid: {validRows.length}
              </span>
              {uploadedCount > 0 && (
                <span className="px-3 py-1.5 rounded-lg bg-indigo-500/10 text-indigo-300 border border-indigo-500/20 font-semibold">
                  Uploaded: {uploadedCount}
                </span>
              )}
              {failedCount > 0 && (
                <span className="px-3 py-1.5 rounded-lg bg-rose-500/10 text-rose-400 border border-rose-500/20 font-semibold">
                  Failed: {failedCount}
                </span>
              )}
              {isImporting && (
                <span className="text-indigo-400 font-medium flex items-center gap-2">
                  <Loader2 className="w-4 h-4 animate-spin" />
                  Uploading {progress.done} / {progress.total}...
                </span>
              )}
            </div>

            <button
              type="button"
              disabled={isImporting || validRows.length === 0 || uploadedCount === validRows.length}
              onClick={handleBulkUpload}
              className="px-6 py-3 bg-emerald-600 hover:bg-emerald-500 text-white rounded-xl text-sm font-bold inline-flex items-center justify-center gap-2 shadow-lg shadow-emerald-600/20 transition-all disabled:opacity-50 cursor-pointer"
            >
              {isImporting ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Uploading Products...</span>
                </>
              ) : (
                <>
                  <PackageCheck className="w-4 h-4" />
                  <span>Upload All Products ({validRows.length - uploadedCount})</span>
                </>
              )}
            </button>
          </div>
        )}

        {/* Preview Table */}
        {rows.length > 0 && (
          <div className="bg-slate-900/80 border border-slate-800 rounded-2xl overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs text-slate-300">
                <thead className="bg-slate-950/80 uppercase font-semibold text-slate-400 border-b border-slate-800">
                  <tr>
                    <th className="px-4 py-3">Row</th>
                    <th className="px-4 py-3">Product</th>
                    <th className="px-4 py-3">Category</th>
                    <th className="px-4 py-3">Price</th>
                    <th className="px-4 py-3">Qty</th>
                    <th className="px-4 py-3">Images</th>
                    <th className="px-4 py-3">Colors</th>
                    <th className="px-4 py-3 text-right">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60">
                  {rows.map((row) => (
                    <tr key={row.rowKey} className="hover:bg-slate-800/30">
                      <td className="px-4 py-3 font-mono text-slate-500">
                        {row.sourceRowNumbers.join(', ')}
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-3">
                          {row.images[0] ? (
                            <img
                              src={row.images[0]}
                              alt={row.name}
                              className="w-10 h-10 rounded-lg object-cover bg-slate-800 shrink-0"
                            />
                          ) : (
                            <div className="w-10 h-10 rounded-lg bg-slate-800 flex items-center justify-center text-slate-600 shrink-0">
                              —
                            </div>
                          )}
                          <div className="min-w-0">
                            <p className="font-semibold text-white truncate max-w-[240px]">
                              {row.name || '(Untitled)'}
                            </p>
                            <p className="text-[11px] text-slate-500">
                              {row.productId ? `ID: ${row.productId}` : ''} {row.sku ? `· SKU: ${row.sku}` : ''}
                            </p>
                          </div>
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        <span className="text-slate-200">{row.categoryName || 'Fallback'}</span>
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        <span className="font-semibold text-emerald-400">₹{row.price}</span>
                        {row.compareAtPrice && (
                          <span className="ml-1.5 line-through text-slate-500">₹{row.compareAtPrice}</span>
                        )}
                      </td>
                      <td className="px-4 py-3 font-medium">{row.stock}</td>
                      <td className="px-4 py-3">{row.images.length}</td>
                      <td className="px-4 py-3">
                        {row.colors.length > 0 ? row.colors.join(', ') : <span className="text-slate-500">—</span>}
                      </td>
                      <td className="px-4 py-3 text-right">
                        {row.validationError ? (
                          <span className="inline-flex items-center gap-1 text-amber-400 font-medium">
                            <AlertTriangle className="w-3.5 h-3.5" />
                            {row.validationError}
                          </span>
                        ) : row.status === 'success' ? (
                          <span className="inline-flex items-center gap-1 text-emerald-400 font-semibold">
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            Uploaded
                          </span>
                        ) : row.status === 'uploading' ? (
                          <span className="inline-flex items-center gap-1 text-indigo-400 font-semibold">
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            Uploading
                          </span>
                        ) : row.status === 'error' ? (
                          <span
                            className="inline-flex items-center gap-1 text-rose-400 font-medium"
                            title={row.uploadError}
                          >
                            <XCircle className="w-3.5 h-3.5" />
                            {row.uploadError || 'Failed'}
                          </span>
                        ) : (
                          <span className="text-slate-400">Ready</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}

