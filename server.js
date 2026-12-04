require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');

const app = express();
app.use(cors());
app.use(express.json({ limit: '5mb' }));

const pool = new Pool({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
});

const formatOrder = (orderRow, itemRows = []) => {
  const dt = new Date(orderRow.created_at);
  const dua = n => String(n).padStart(2, '0');
  const tanggal = `${dt.getFullYear()}-${dua(dt.getMonth() + 1)}-${dua(dt.getDate())}`;
  const jam = `${dua(dt.getHours())}:${dua(dt.getMinutes())}`;

  return {
    invoice: orderRow.order_code,
    tanggal,
    jam,
    kasir: orderRow.cashier_name,
    metode: orderRow.payment_method,
    subtotal: Number(orderRow.subtotal_amount),
    diskon: Number(orderRow.discount_amount),
    pajak: Number(orderRow.tax_amount),
    total: Number(orderRow.total_amount),
    uang: Number(orderRow.paid_amount),
    kembalian: Number(orderRow.change_amount),
    status: orderRow.status,
    items: itemRows.map(i => ({
      id: i.menu_id,
      nama: i.menu_name_snapshot,
      harga: Number(i.unit_price_snapshot),
      qty: Number(i.qty),
      line_total: Number(i.line_total),
    })),
  };
};

// Ambil semua produk
app.get('/api/menus', async (req, res) => {
  try {
    const r = await pool.query('SELECT id, name, price, stock, image_url FROM menus ORDER BY created_at ASC, id ASC');
    res.json(r.rows.map(row => ({
      id: row.id,
      nama: row.name,
      harga: Number(row.price),
      stok: Number(row.stock),
      gambar: row.image_url || '',
    })));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Tambah produk baru
app.post('/api/menus', async (req, res) => {
  const { id, nama, harga, stok = 0, gambar = '' } = req.body;
  try {
    const menuId = id || 'p' + Date.now();
    const r = await pool.query(
      `INSERT INTO menus (id, name, price, stock, image_url)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, name, price, stock, image_url`,
      [menuId, nama, Number(harga), Number(stok), gambar]
    );
    const row = r.rows[0];
    res.status(201).json({
      id: row.id,
      nama: row.name,
      harga: Number(row.price),
      stok: Number(row.stock),
      gambar: row.image_url || '',
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Tambah / kurangi stok
app.patch('/api/menus/:id/stock', async (req, res) => {
  const { id } = req.params;
  const { delta } = req.body;
  try {
    const r = await pool.query(
      `UPDATE menus
       SET stock = stock + $1
       WHERE id = $2 AND stock + $1 >= 0
       RETURNING id, name, price, stock, image_url`,
      [Number(delta), id]
    );
    if (!r.rows.length) {
      return res.status(400).json({ error: 'Produk tidak ditemukan atau stok tidak cukup' });
    }
    const row = r.rows[0];
    res.json({
      id: row.id,
      nama: row.name,
      harga: Number(row.price),
      stok: Number(row.stock),
      gambar: row.image_url || '',
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Simpan transaksi & potong stok secara atomik
app.post('/api/orders', async (req, res) => {
  const {
    cashier_name = 'Admin HiTea',
    payment_method = 'Cash',
    subtotal = 0,
    diskon = 0,
    pajak = 0,
    total,
    uang,
    items = [],
  } = req.body;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    if (!Array.isArray(items) || !items.length) {
      throw new Error('Keranjang masih kosong');
    }

    const verified = [];
    for (const item of items) {
      const mRes = await client.query('SELECT * FROM menus WHERE id = $1 FOR UPDATE', [item.id]);
      const menu = mRes.rows[0];
      if (!menu) throw new Error(`Produk ${item.nama || item.id} tidak ditemukan`);
      if (Number(menu.stock) < Number(item.qty)) {
        throw new Error(`Stok ${menu.name} tersisa ${menu.stock}`);
      }
      await client.query('UPDATE menus SET stock = stock - $1 WHERE id = $2', [Number(item.qty), menu.id]);
      verified.push({
        menu_id: menu.id,
        name: menu.name,
        price: Number(menu.price),
        qty: Number(item.qty),
        line_total: Number(menu.price) * Number(item.qty),
      });
    }

    const totalNum = Number(total);
    const paidNum = Number(uang);
    if (paidNum < totalNum) {
      throw new Error('Nominal uang kurang dari total tagihan');
    }

    const changeNum = paidNum - totalNum;
    const countRes = await client.query('SELECT COUNT(*)::int AS jml FROM orders WHERE created_at::date = CURRENT_DATE');
    const urut = String(countRes.rows[0].jml + 1).padStart(4, '0');
    const now = new Date();
    const dua = n => String(n).padStart(2, '0');
    const orderCode = `INV-${now.getFullYear()}${dua(now.getMonth() + 1)}${dua(now.getDate())}-${urut}`;

    const oRes = await client.query(
      `INSERT INTO orders
        (order_code, cashier_name, payment_method, subtotal_amount, discount_amount, tax_amount, total_amount, paid_amount, change_amount, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'Lunas')
       RETURNING *`,
      [orderCode, cashier_name, payment_method, Number(subtotal), Number(diskon), Number(pajak), totalNum, paidNum, changeNum]
    );
    const orderRow = oRes.rows[0];

    for (const v of verified) {
      await client.query(
        `INSERT INTO order_items (order_id, menu_id, menu_name_snapshot, unit_price_snapshot, qty, line_total)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [orderRow.id, v.menu_id, v.name, v.price, v.qty, v.line_total]
      );
    }

    await client.query('COMMIT');
    const savedItems = verified.map(v => ({
      menu_id: v.menu_id,
      menu_name_snapshot: v.name,
      unit_price_snapshot: v.price,
      qty: v.qty,
      line_total: v.line_total,
    }));
    res.status(201).json(formatOrder(orderRow, savedItems));
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(400).json({ error: err.message });
  } finally {
    client.release();
  }
});

// Ambil histori transaksi (termasuk item-nya untuk kolom Item di histori.html)
app.get('/api/orders', async (req, res) => {
  try {
    const ordersRes = await pool.query('SELECT * FROM orders ORDER BY created_at DESC');
    const itemsRes = await pool.query('SELECT * FROM order_items ORDER BY id ASC');

    const mapItems = {};
    for (const item of itemsRes.rows) {
      if (!mapItems[item.order_id]) mapItems[item.order_id] = [];
      mapItems[item.order_id].push(item);
    }

    res.json(ordersRes.rows.map(o => formatOrder(o, mapItems[o.id] || [])));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Ambil 1 detail struk berdasarkan invoice
app.get('/api/orders/:invoice', async (req, res) => {
  try {
    const oRes = await pool.query('SELECT * FROM orders WHERE order_code = $1', [req.params.invoice]);
    if (!oRes.rows.length) {
      return res.status(404).json({ error: 'Transaksi tidak ditemukan' });
    }
    const orderRow = oRes.rows[0];
    const iRes = await pool.query('SELECT * FROM order_items WHERE order_id = $1 ORDER BY id ASC', [orderRow.id]);
    res.json(formatOrder(orderRow, iRes.rows));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.listen(process.env.PORT || 3000, () => {
  console.log(`Server HiTea aktif di http://localhost:${process.env.PORT || 3000}`);
});