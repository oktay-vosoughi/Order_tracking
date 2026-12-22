import React, { useEffect, useMemo, useState } from 'react';
import { RefreshCw, Download } from 'lucide-react';
import { fetchMainDepotOutflow } from './api';
import { downloadWorkbook } from './utils/excel';
import { matchesItemSearch } from './itemSearch.mjs';

const fmt = (value) => Number(value || 0).toLocaleString('tr-TR', { maximumFractionDigits: 2 });
const fmtDate = (value) => {
  const date = value ? new Date(value) : null;
  return date && !isNaN(date) ? date.toLocaleDateString('tr-TR') : '—';
};

// Son 3 ayda ana depodan çıkan miktar — her malzeme (kit) için.
export default function MainDepotOutflow() {
  const [data, setData] = useState({ items: [], months: 3, since: '', departments: [] });
  const [department, setDepartment] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [search, setSearch] = useState('');
  const [onlyWithOutflow, setOnlyWithOutflow] = useState(true);

  const load = async (dept = department) => {
    setLoading(true);
    setError(null);
    try {
      setData(await fetchMainDepotOutflow(dept));
    } catch (e) {
      setError(e?.message || 'YÜKLEME HATASI');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(department); }, [department]);

  const rows = useMemo(() => data.items
    .filter((item) => !onlyWithOutflow || item.totalQty > 0)
    .filter((item) => matchesItemSearch(item, search, [])), [data.items, search, onlyWithOutflow]);

  const exportExcel = () => downloadWorkbook([{
    name: department ? `Son 3 Ay - ${department}`.slice(0, 31) : 'Son 3 Ay Çıkış',
    rows: rows.map((item) => ({
      'Kod': item.code,
      'Malzeme': item.name,
      'Birim': item.packageUnit || item.unit || '',
      'Toplam Çıkış (3 ay)': item.totalQty,
      'Aylık Ortalama': item.monthlyAvg,
      'Bölüm Dağıtımı': item.distributedQty,
      'CEP DEPO\'ya Doğrudan': item.cepDirectQty,
      'Doğrudan Tüketim': item.consumedQty,
      'Güncel Stok': item.currentStock,
      'Son Çıkış': fmtDate(item.lastOutAt)
    }))
  }], 'Son_3_Ay_Ana_Depo_Cikis.xlsx');

  return (
    <div className="bg-white rounded-xl shadow p-4">
      <div className="flex items-center justify-between mb-3 flex-wrap gap-2">
        <div>
          <h3 className="text-lg font-bold">Son {data.months} Ay Ana Depo Çıkışı</h3>
          <p className="text-xs text-gray-500">{data.since ? `${fmtDate(data.since)} – bugün · ` : ''}{department ? `${department} · ` : ''}{rows.length} malzeme · miktarlar koli/paket cinsinden</p>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          {data.departments.length > 1 && (
            <select value={department} onChange={(event) => setDepartment(event.target.value)} className="px-3 py-1.5 border rounded text-sm" aria-label="Bölüm">
              <option value="">Tüm bölümler</option>
              {data.departments.map((name) => <option key={name} value={name}>{name}</option>)}
            </select>
          )}
          <input
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Malzeme ara…"
            className="px-3 py-1.5 border rounded text-sm"
          />
          <label className="flex items-center gap-1 text-xs">
            <input type="checkbox" checked={onlyWithOutflow} onChange={(event) => setOnlyWithOutflow(event.target.checked)} />
            Sadece çıkış olanlar
          </label>
          <button onClick={exportExcel} disabled={!rows.length} className="flex items-center gap-1 px-2 py-1 text-xs border rounded hover:bg-gray-50">
            <Download size={14} /> Excel
          </button>
          <button onClick={() => load()} disabled={loading} className="flex items-center gap-1 px-2 py-1 text-xs border rounded hover:bg-gray-50">
            <RefreshCw size={14} /> {loading ? 'Yükleniyor…' : 'Yenile'}
          </button>
        </div>
      </div>
      {error && <p className="text-sm text-red-600 mb-2">{error}</p>}
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-gray-50">
            <tr>
              <th className="px-3 py-2 text-left text-xs font-semibold">Malzeme</th>
              <th className="px-3 py-2 text-right text-xs font-semibold">Toplam çıkış</th>
              <th className="px-3 py-2 text-right text-xs font-semibold">Aylık ort.</th>
              <th className="px-3 py-2 text-right text-xs font-semibold" title="/api/distribute ile bölüm veya CEP DEPO'ya verilenler">Bölüm dağıtımı</th>
              <th className="px-3 py-2 text-right text-xs font-semibold" title="Doğrudan CEP DEPO'ya verilenler">CEP DEPO (doğrudan)</th>
              <th className="px-3 py-2 text-right text-xs font-semibold">Doğrudan tüketim</th>
              <th className="px-3 py-2 text-right text-xs font-semibold">Güncel stok</th>
              <th className="px-3 py-2 text-left text-xs font-semibold">Son çıkış</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {rows.map((item) => (
              <tr key={item.itemId} className="hover:bg-gray-50">
                <td className="px-3 py-2">
                  <div className="font-medium">{item.name}</div>
                  <div className="text-xs text-gray-500">{item.code}{item.packageUnit || item.unit ? ` · ${item.packageUnit || item.unit}` : ''}</div>
                </td>
                <td className="px-3 py-2 text-right font-bold">{fmt(item.totalQty)}</td>
                <td className="px-3 py-2 text-right">{fmt(item.monthlyAvg)}</td>
                <td className="px-3 py-2 text-right">{fmt(item.distributedQty)}</td>
                <td className="px-3 py-2 text-right">{fmt(item.cepDirectQty)}</td>
                <td className="px-3 py-2 text-right">{fmt(item.consumedQty)}</td>
                <td className="px-3 py-2 text-right">{fmt(item.currentStock)}</td>
                <td className="px-3 py-2">{fmtDate(item.lastOutAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {!rows.length && !loading && <p className="text-center text-gray-500 py-8">Bu dönemde ana depodan çıkış kaydı bulunamadı.</p>}
      </div>
    </div>
  );
}
