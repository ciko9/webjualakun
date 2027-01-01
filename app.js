(() => {
  'use strict';

  const SUPABASE_URL = 'https://wyuufidwomnajaykehmb.supabase.co';
  const SUPABASE_KEY = 'sb_publishable_XNPPxATJVt3_Fc78Qv6aww_TMeZoPKF';
  const sb = supabase.createClient(SUPABASE_URL, SUPABASE_KEY);

  let currentUser = null;
  let currentProfile = null;
  let productsCache = [];
  let ordersCache = [];
  let settingsCache = {};
  let pendingApprovalsCache = [];
  let webhookLogsCache = [];
  let activeTab = 'home';
  let activeAdminTab = 'overview';
  let activeFolder = 'Semua';
  let searchQuery = '';
  let customerSearchQuery = '';

  const $ = (id) => document.getElementById(id);
  const formatIDR = (n) => 'Rp ' + Number(n || 0).toLocaleString('id-ID');
  const escapeHtml = (s) => String(s || '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  function showToast(msg) {
    const wrap = $('toastWrap'); if (!wrap) return;
    const el = document.createElement('div');
    el.className = 'toast-pill'; el.textContent = msg;
    wrap.appendChild(el);
    setTimeout(() => el.remove(), 4500);
  }

  function copySafe(text) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      document.execCommand('copy'); document.body.removeChild(ta);
      showToast('Disalin ke clipboard');
    } catch (_) { showToast('Gagal menyalin'); }
  }

  function readFileDataURL(file) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result || ''));
      r.onerror = reject;
      r.readAsDataURL(file);
    });
  }

  // ===== AUTH =====
  async function resolveEmail(identifier) {
    const id = String(identifier || '').trim().toLowerCase();
    if (!id) return null;
    if (id.includes('@')) return id;

    const { data, error } = await sb.from('profiles')
      .select('contact_email')
      .eq('username', id)
      .maybeSingle();

    if (error) console.error('lookup username error:', error);
    return data?.contact_email || null;
  }

  async function refreshSession() {
    const { data: { session }, error: sessErr } = await sb.auth.getSession();
    if (sessErr) console.error('getSession error:', sessErr);

    currentUser = session?.user || null;

    if (!currentUser) {
      currentProfile = null;
      syncAuthGate();
      return;
    }

    let { data: prof, error: profErr } = await sb.from('profiles')
      .select('*').eq('id', currentUser.id).maybeSingle();

    if (profErr) console.error('select profile error:', profErr);

    if (!prof) {
      const fallbackUsername = (currentUser.email || 'user').split('@')[0] + '_' + Math.random().toString(36).slice(2, 6);
      const { data: created, error: createErr } = await sb.from('profiles')
        .insert({
          id: currentUser.id,
          username: fallbackUsername,
          role: 'customer',
          contact_email: currentUser.email || null
        })
        .select()
        .maybeSingle();

      if (createErr) console.error('auto-create profile error:', createErr);
      prof = created || null;
    }

    currentProfile = prof;
    syncAuthGate();
  }

  function syncAuthGate() {
    const gate = $('authGate');
    const modal = $('modalOverlay');
    const loggedIn = Boolean(currentUser && currentProfile);

    gate.classList.toggle('hidden', loggedIn);
    gate.style.pointerEvents = loggedIn ? 'none' : 'auto';
    if (modal) modal.classList.add('hidden');

    const isAdm = currentProfile?.role === 'admin';
    $('navAdminBtn')?.classList.toggle('hidden', !isAdm);
    const nav = document.querySelector('.bottom-nav');
    if (nav) nav.style.setProperty('--nav-cols', isAdm ? '5' : '4');
    if (!isAdm && activeTab === 'admin') activeTab = 'home';
  }

  async function doLogin(identifier, password) {
    const email = await resolveEmail(identifier);
    if (!email) {
      showToast('Username tidak ditemukan. Daftar dulu atau pakai email.');
      return;
    }

    const { error } = await sb.auth.signInWithPassword({ email, password });
    if (error) {
      showToast('Login gagal: ' + error.message);
      return;
    }

    await refreshSession();

    if (!currentProfile) {
      showToast('Login OK, tapi profil tidak ditemukan.');
      return;
    }

    showToast('Masuk sebagai ' + currentProfile.username);
    switchTab(currentProfile.role === 'admin' ? 'admin' : 'home');
    await loadAllData();
    renderAll();
  }

  async function doRegister(username, password, emailOptional) {
    const uname = String(username || '').trim().toLowerCase();
    if (!/^[a-z0-9_]{3,20}$/.test(uname)) {
      showToast('Username 3-20 karakter, hanya huruf/angka/underscore');
      return;
    }

    const { data: existing } = await sb.from('profiles')
      .select('id').eq('username', uname).maybeSingle();

    if (existing) {
      showToast('Username sudah dipakai');
      return;
    }

    const email = String(emailOptional || '').trim() || `${uname}@koomarket.id`;

    const { data, error } = await sb.auth.signUp({
      email, password,
      options: { data: { username: uname } }
    });

    if (error) {
      if (error.message.includes('rate limit') || error.status === 429) {
        showToast('Terlalu banyak percobaan. Tunggu 1 jam atau matikan Confirm email.');
      } else {
        showToast('Daftar gagal: ' + error.message);
      }
      return;
    }

    if (data.user) {
      await sb.from('profiles')
        .update({ contact_email: String(emailOptional || '').trim() || null })
        .eq('id', data.user.id);
    }

    if (!data.session) {
      showToast('Akun dibuat. Silakan login.');
      return;
    }

    await refreshSession();
    showToast('Akun dibuat, selamat datang!');
    await loadAllData();
    renderAll();
    switchTab('home');
  }

  async function doLogout() {
    await sb.auth.signOut();
    currentUser = null; currentProfile = null;
    productsCache = []; ordersCache = []; settingsCache = {};
    pendingApprovalsCache = []; webhookLogsCache = [];
    syncAuthGate();
    showToast('Log out berhasil');
  }

  // ===== DATA =====
  async function loadAllData() {
    try {
      const { data: products } = await sb.from('products')
        .select('*').eq('is_active', true).order('created_at', { ascending: false });
      productsCache = products || [];

      if (currentUser) {
        const { data: orders } = await sb.from('orders')
          .select('*').order('created_at', { ascending: false });
        ordersCache = orders || [];
      }

      const { data: settings } = await sb.from('store_settings').select('*');
      settingsCache = {};
      (settings || []).forEach(s => { settingsCache[s.key] = s.value; });

      if (currentProfile?.role === 'admin') {
        const { data: pending } = await sb.rpc('admin_list_pending');
        pendingApprovalsCache = pending || [];

        const { data: logs } = await sb.from('webhook_logs')
          .select('*').order('created_at', { ascending: false }).limit(35);
        webhookLogsCache = logs || [];
      }
    } catch (e) {
      console.error('loadAllData error:', e);
    }
  }

  // ===== RENDER =====
  function renderAll() {
    renderHeaderAndBadges();
    renderFolders();
    renderCatalog();
    renderOrders();
    renderTransactions();
    renderAdminPanels();
  }

  function renderHeaderAndBadges() {
    const u = currentProfile;
    if (!u) return;

    $('heroSaldo').textContent = formatIDR(u.balance);
    $('profileName').textContent = u.username || '-';
    $('profileEmail').textContent = currentUser?.email || '-';
    $('profileUsername').textContent = u.username || '-';
    $('profileEmailRow').textContent = currentUser?.email || '-';
    $('profileRoleChip').textContent = u.role === 'admin' ? 'ADMIN' : 'MEMBER';
    $('btnProfileAdminShortcut').classList.toggle('hidden', u.role !== 'admin');

    const waLink = $('waChannelLink');
    if (waLink) {
      const raw = settingsCache.wa_channel_url || 'https://whatsapp.com/channel/';
      waLink.href = /^https?:\/\//i.test(raw) ? raw : 'https://whatsapp.com/channel/';
    }

    const banner = $('announceBanner');
    if (banner && settingsCache.announcement) {
      const ann = settingsCache.announcement;
      $('announceBannerText').textContent = `${ann.title || 'Pengumuman'} — ${ann.message || ''}`;
      banner.classList.remove('hidden');
    } else if (banner) {
      banner.classList.add('hidden');
    }

    const oBadge = $('ordersNavBadge');
    oBadge.textContent = String(ordersCache.length);
    oBadge.classList.toggle('hidden', ordersCache.length === 0);

    const pendingCount = ordersCache.filter(o => o.status === 'PENDING').length;
    const aBadge = $('adminPendingBadge');
    if (aBadge) {
      aBadge.textContent = String(pendingCount);
      aBadge.classList.toggle('hidden', pendingCount === 0);
    }
  }

  function renderFolders() {
    const wrap = $('folderPills');
    if (!wrap) return;
    const folders = Array.from(new Set(productsCache.map(p => p.category).filter(Boolean)));
    const list = ['Semua', ...folders];
    wrap.innerHTML = list.map(f => `
      <button type="button" class="folder-pill ${activeFolder === f ? 'active' : ''}" data-folder="${escapeHtml(f)}">${escapeHtml(f)}</button>
    `).join('');
  }

  function renderCatalog() {
    const list = $('accountList');
    if (!list) return;

    let items = productsCache;
    if (activeFolder !== 'Semua') items = items.filter(p => p.category === activeFolder);
    if (searchQuery) {
      const q = searchQuery.toLowerCase();
      items = items.filter(p =>
        (p.name || '').toLowerCase().includes(q) ||
        (p.description || '').toLowerCase().includes(q)
      );
    }

    const countEl = $('catalogCount');
    if (countEl) countEl.textContent = `${items.length} produk`;

    if (items.length === 0) {
      list.innerHTML = '<div class="surface-card p-5 text-center text-xs text-[#9c958e]">Tidak ada produk.</div>';
      return;
    }

    list.innerHTML = items.map(p => `
      <article class="account-row-card">
        <div class="thumb-box">
          ${p.image_url
            ? `<img src="${escapeHtml(p.image_url)}" alt="${escapeHtml(p.name)}">`
            : `<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M8 10h8M8 14h5"/></svg>`}
        </div>
        <div class="flex-1 min-w-0 space-y-2">
          <div class="flex items-start justify-between gap-2">
            <div class="min-w-0">
              <div class="text-[10px] font-bold uppercase tracking-wider text-[#e6d5c1]">${escapeHtml(p.category)}</div>
              <h3 class="text-sm font-extrabold text-[#f4f1ec] truncate">${escapeHtml(p.name)}</h3>
            </div>
            <div class="text-right shrink-0">
              <div class="text-sm font-extrabold text-[#f4f1ec]">${formatIDR(p.unit_price)}</div>
              <div class="text-[10.5px] text-[#9c958e]">Min ${p.min_qty}</div>
            </div>
          </div>
          <p class="text-[11px] text-[#9c958e] line-clamp-2">${escapeHtml(p.description || '')}</p>
          <div class="flex gap-2 pt-0.5">
            <button type="button" class="btn-crimson flex-1 py-1.5 text-xs" data-buy-id="${escapeHtml(p.id)}">Beli</button>
          </div>
        </div>
      </article>
    `).join('');
  }

  function renderOrders() {
    const list = $('ordersList');
    if (!list) return;
    const chip = $('ordersCountChip');
    if (chip) chip.textContent = `${ordersCache.length} pesanan`;

    if (ordersCache.length === 0) {
      list.innerHTML = '<div class="surface-card p-5 text-center text-xs text-[#9c958e]">Belum ada pesanan.</div>';
      return;
    }

    list.innerHTML = ordersCache.map(o => {
      const prod = productsCache.find(p => p.id === o.product_id);
      const isAdminView = currentProfile?.role === 'admin';
      const badgeCls = o.status === 'APPROVED'
        ? 'bg-emerald-400/15 text-emerald-300 border-emerald-400/30'
        : o.status === 'REJECTED' || o.status === 'EXPIRED'
          ? 'bg-rose-400/15 text-rose-300 border-rose-400/30'
          : 'bg-amber-400/15 text-amber-300 border-amber-400/30';
      return `
        <div class="surface-card p-4 space-y-2.5">
          <div class="flex items-start justify-between gap-2">
            <div>
              <div class="text-xs font-extrabold text-[#f4f1ec]">${escapeHtml(prod?.name || 'Produk')} (x${o.qty})</div>
              <div class="text-[11px] text-[#9c958e]">${formatIDR(o.total_price)} • ${escapeHtml(o.payment_method || 'SALDO')}</div>
              ${isAdminView ? `<div class="text-[10px] text-[#9c958e]">Pembeli: ${escapeHtml(o.user_id.slice(0, 8))}</div>` : ''}
            </div>
            <span class="text-[10px] font-bold px-2 py-0.5 rounded-full border ${badgeCls}">${escapeHtml(o.status)}</span>
          </div>
          ${o.status === 'APPROVED' ? `
            <button type="button" class="btn-sand w-full py-2 text-xs" data-view-cred="${escapeHtml(o.id)}">Lihat Kredensial</button>
          ` : ''}
          ${o.proof_url ? `
            <button type="button" class="btn-ghost w-full py-2 text-xs" data-view-proof-url="${escapeHtml(o.proof_url)}">Lihat Bukti TF</button>
          ` : ''}
        </div>
      `;
    }).join('');
  }

  function renderTransactions() {
    const list = $('txList');
    if (!list) return;
    if (ordersCache.length === 0) {
      list.innerHTML = '<div class="surface-card p-5 text-center text-xs text-[#9c958e]">Belum ada transaksi.</div>';
      return;
    }
    list.innerHTML = ordersCache.map(o => `
      <div class="surface-card p-3.5 flex items-center justify-between gap-2 text-xs">
        <div>
          <div class="font-bold text-[#f4f1ec]">Order ${escapeHtml(o.id.slice(0, 8))}</div>
          <div class="text-[10.5px] text-[#9c958e]">${new Date(o.created_at).toLocaleString('id-ID')} • ${o.status}</div>
        </div>
        <div class="font-extrabold text-rose-300">-${formatIDR(o.total_price)}</div>
      </div>
    `).join('');
  }

  // ===== ADMIN =====
  async function renderAdminPanels() {
    if (currentProfile?.role !== 'admin') return;
    if (activeAdminTab === 'overview') await renderAdminOverview();
    if (activeAdminTab === 'payments') await renderAdminPayments();
    if (activeAdminTab === 'customers') await renderAdminCustomers();
    if (activeAdminTab === 'products') await renderAdminProducts();
    if (activeAdminTab === 'announcements') await renderAdminAnnouncements();
    if (activeAdminTab === 'qris') await renderAdminQris();
    if (activeAdminTab === 'webhook') await renderAdminWebhook();
    if (activeAdminTab === 'branding') await renderAdminBranding();
  }

  async function renderAdminOverview() {
    const { data: allOrders } = await sb.from('orders').select('*');
    const done = (allOrders || []).filter(o => o.status === 'APPROVED');
    const revenue = done.reduce((s, o) => s + Number(o.total_price || 0), 0);
    const { count: custCount } = await sb.from('profiles')
      .select('*', { count: 'exact', head: true });

    $('admin-panel-overview').innerHTML = `
      <div class="grid grid-cols-2 gap-2.5">
        <div class="surface-card p-3.5"><div class="text-[10.5px] text-[#9c958e]">Total Penjualan</div><div class="text-base font-extrabold text-[#f4f1ec] mt-1">${done.length}</div></div>
        <div class="surface-card p-3.5"><div class="text-[10.5px] text-[#9c958e]">Total Pelanggan</div><div class="text-base font-extrabold text-[#f4f1ec] mt-1">${custCount || 0}</div></div>
        <div class="surface-card p-3.5 col-span-2"><div class="text-[10.5px] text-[#9c958e]">Pemasukan</div><div class="text-base font-extrabold text-emerald-300 mt-1">${formatIDR(revenue)}</div></div>
      </div>
    `;
  }

  async function renderAdminPayments() {
    const el = $('admin-panel-payments');
    const pending = pendingApprovalsCache || [];
    if (pending.length === 0) {
      el.innerHTML = '<div class="surface-card p-5 text-center text-xs text-[#9c958e]">Tidak ada pembayaran pending.</div>';
      return;
    }
    el.innerHTML = pending.map(p => `
      <div class="surface-card p-4 space-y-3">
        <div class="flex items-start gap-3">
          <img src="${escapeHtml(p.proof_url || '')}" alt="Bukti TF" class="w-16 h-16 rounded-xl object-cover border border-white/15 shrink-0 bg-white">
          <div class="min-w-0 flex-1 space-y-1">
            <div class="flex items-center justify-between gap-2">
              <span class="text-xs font-extrabold text-[#f4f1ec]">${p.type === 'topup' ? 'Top Up Saldo' : 'Order QRIS'}</span>
              <span class="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-400/15 text-amber-300 border border-amber-400/30">Pending</span>
            </div>
            <div class="text-[11px] text-[#e6d5c1]">Username: <strong class="text-[#f4f1ec]">@${escapeHtml(p.username || '-')}</strong></div>
            <div class="text-[10.5px] text-[#9c958e] truncate">Email: ${escapeHtml(p.contact_email || '-')}</div>
            <div class="text-[11px] text-[#f4f1ec] font-semibold">${escapeHtml(p.label || '-')}</div>
            <div class="text-[11px] font-extrabold text-[#e6d5c1]">Total: ${formatIDR(p.amount)}</div>
          </div>
        </div>
        <div class="flex gap-2">
          <button type="button" class="btn-sand flex-1 py-2 text-xs" data-accept-pending="${escapeHtml(p.id)}">Approve</button>
          <button type="button" class="btn-ghost flex-1 py-2 text-xs text-rose-300" data-reject-pending="${escapeHtml(p.id)}">Tolak</button>
        </div>
      </div>
    `).join('');
  }

  async function renderAdminCustomers() {
    const { data: customers } = await sb.from('profiles')
      .select('*').order('created_at', { ascending: false });
    const q = customerSearchQuery.trim().toLowerCase();
    const filtered = (customers || []).filter(c => {
      if (!q) return true;
      return (c.username || '').toLowerCase().includes(q) ||
             (c.contact_email || '').toLowerCase().includes(q) ||
             (c.id || '').toLowerCase().includes(q);
    });

    $('admin-panel-customers').innerHTML = `
      <div class="surface-card p-3 space-y-2">
        <input type="search" id="adminCustomerSearch" class="field-input" value="${escapeHtml(customerSearchQuery)}" placeholder="Cari username, email, ID...">
        <div class="text-[10.5px] text-[#9c958e]">Menampilkan ${filtered.length} dari ${(customers || []).length} pelanggan</div>
      </div>
      ${filtered.map(c => `
        <div class="surface-card p-3.5 space-y-2 text-xs">
          <div class="flex items-center justify-between gap-2">
            <div class="min-w-0">
              <div class="font-bold text-[#f4f1ec] truncate">@${escapeHtml(c.username || '-')}</div>
              <div class="text-[10.5px] text-[#9c958e] truncate">${escapeHtml(c.contact_email || '-')} • ${escapeHtml(c.role || 'customer')}</div>
            </div>
            <div class="font-extrabold text-[#e6d5c1] shrink-0">${formatIDR(c.balance)}</div>
          </div>
          <div class="flex gap-2">
            <button type="button" class="btn-sand flex-1 py-1.5 text-xs" data-bal-id="${escapeHtml(c.id)}" data-delta="50000">+50rb</button>
            <button type="button" class="btn-ghost flex-1 py-1.5 text-xs" data-bal-id="${escapeHtml(c.id)}" data-delta="-50000">-50rb</button>
          </div>
        </div>
      `).join('')}
    `;

    $('adminCustomerSearch')?.addEventListener('input', (e) => {
      customerSearchQuery = e.target.value;
      renderAdminCustomers();
    });
  }

  async function renderAdminProducts() {
    const el = $('admin-panel-products');
    el.innerHTML = `
      <div class="surface-card p-3.5 flex items-center justify-between gap-2">
        <div>
          <div class="text-xs font-extrabold text-[#f4f1ec]">Kelola Produk</div>
          <div class="text-[10.5px] text-[#9c958e]">Total ${productsCache.length} produk</div>
        </div>
        <button type="button" id="btnAddProduct" class="btn-sand py-1.5 px-3 text-xs">+ Produk</button>
      </div>
      ${productsCache.map(p => `
        <div class="surface-card p-3.5 space-y-2 text-xs">
          <div class="flex items-start justify-between gap-2">
            <div class="min-w-0">
              <div class="text-[10px] font-bold uppercase tracking-wider text-[#e6d5c1]">${escapeHtml(p.category)}</div>
              <div class="font-extrabold text-[#f4f1ec] truncate">${escapeHtml(p.name)}</div>
              <div class="text-[10.5px] text-[#9c958e]">${formatIDR(p.unit_price)} • Min ${p.min_qty}</div>
            </div>
            <div class="flex gap-1.5 shrink-0">
              <button type="button" class="btn-ghost py-1 px-2.5 text-[11px]" data-edit-prod="${escapeHtml(p.id)}">Edit</button>
              <button type="button" class="btn-ghost py-1 px-2 text-[11px] text-rose-300" data-delete-prod="${escapeHtml(p.id)}">Hapus</button>
            </div>
          </div>
        </div>
      `).join('')}
    `;

    $('btnAddProduct')?.addEventListener('click', () => openProductModal());
  }

  function openProductModal(productId = null) {
    const p = productId ? productsCache.find(x => x.id === productId) : null;
    openModal(p ? 'Edit Produk' : 'Tambah Produk', `
      <div class="space-y-2">
        <input type="text" id="prodName" class="field-input" placeholder="Nama produk" value="${escapeHtml(p?.name || '')}">
        <input type="text" id="prodCategory" class="field-input" placeholder="Kategori" value="${escapeHtml(p?.category || '')}">
        <input type="number" id="prodPrice" class="field-input" placeholder="Harga satuan" value="${p?.unit_price || 25000}">
        <input type="number" id="prodMinQty" class="field-input" placeholder="Min qty" value="${p?.min_qty || 1}">
        <textarea id="prodDesc" class="field-input" rows="3" placeholder="Deskripsi">${escapeHtml(p?.description || '')}</textarea>
        <input type="text" id="prodImage" class="field-input" placeholder="URL gambar (opsional)" value="${escapeHtml(p?.image_url || '')}">
        <button type="button" id="btnSaveProduct" class="btn-sand w-full py-2.5">Simpan</button>
      </div>
    `);
    $('btnSaveProduct')?.addEventListener('click', async () => {
      const { error } = await sb.rpc('admin_upsert_product', {
        p_id: productId,
        p_name: $('prodName').value.trim(),
        p_category: $('prodCategory').value.trim(),
        p_unit_price: parseInt($('prodPrice').value, 10) || 0,
        p_min_qty: parseInt($('prodMinQty').value, 10) || 1,
        p_description: $('prodDesc').value.trim(),
        p_image_url: $('prodImage').value.trim(),
        p_is_active: true
      });
      if (error) { showToast('Gagal simpan: ' + error.message); return; }
      showToast('Produk disimpan');
      closeModal();
      await loadAllData();
      renderAll();
    });
  }

  async function renderAdminAnnouncements() {
    const el = $('admin-panel-announcements');
    const ann = settingsCache.announcement || {};
    el.innerHTML = `
      <div class="surface-card p-4 space-y-2.5 text-xs">
        <div class="font-extrabold text-[#f4f1ec]">Pengumuman</div>
        <input type="text" id="annTitle" class="field-input" placeholder="Judul" value="${escapeHtml(ann.title || '')}">
        <textarea id="annMsg" class="field-input" rows="3" placeholder="Isi pengumuman">${escapeHtml(ann.message || '')}</textarea>
        <button type="button" id="btnSaveAnn" class="btn-sand w-full py-2.5">Simpan Pengumuman</button>
      </div>
    `;
    $('btnSaveAnn')?.addEventListener('click', async () => {
      const { error } = await sb.rpc('admin_set_setting', {
        p_key: 'announcement',
        p_value: { title: $('annTitle').value.trim(), message: $('annMsg').value.trim() }
      });
      if (error) { showToast('Gagal: ' + error.message); return; }
      showToast('Pengumuman disimpan');
      await loadAllData();
      renderAll();
    });
  }

  async function renderAdminQris() {
    const el = $('admin-panel-qris');
    const qris = settingsCache.qris_image || '';
    el.innerHTML = `
      <div class="surface-card p-4 space-y-3 text-xs">
        <div class="font-extrabold text-[#f4f1ec]">QRIS Toko</div>
        ${qris ? `<img src="${escapeHtml(qris)}" class="qris-preview" alt="QRIS">` : '<div class="text-[#9c958e]">Belum ada QRIS</div>'}
        <input type="text" id="qrisUrl" class="field-input" placeholder="URL gambar QRIS" value="${escapeHtml(qris)}">
        <button type="button" id="btnSaveQris" class="btn-sand w-full py-2.5">Simpan QRIS</button>
      </div>
    `;
    $('btnSaveQris')?.addEventListener('click', async () => {
      const { error } = await sb.rpc('admin_set_setting', {
        p_key: 'qris_image',
        p_value: $('qrisUrl').value.trim()
      });
      if (error) { showToast('Gagal: ' + error.message); return; }
      showToast('QRIS disimpan');
      await loadAllData();
      renderAll();
    });
  }

  async function renderAdminWebhook() {
    const el = $('admin-panel-webhook');
    const wh = settingsCache.webhook || {};
    const logs = webhookLogsCache || [];
    el.innerHTML = `
      <div class="surface-card p-4 space-y-3 text-xs">
        <div class="font-extrabold text-[#f4f1ec]">Webhook</div>
        <input type="text" id="whUrl" class="field-input" placeholder="URL webhook" value="${escapeHtml(wh.url || '')}">
        <button type="button" id="btnSaveWh" class="btn-sand w-full py-2.5">Simpan Webhook</button>
        <div class="pt-2 border-t border-white/10 space-y-1.5">
          <div class="font-bold text-[#e6d5c1]">Log (${logs.length})</div>
          ${logs.length === 0 ? '<div class="text-[#9c958e]">Belum ada log.</div>' : logs.map(l => `
            <div class="rounded-xl bg-black/35 border border-white/5 p-2 text-[10.5px]">
              <div class="flex justify-between"><span class="font-bold text-[#f4f1ec]">${escapeHtml(l.event)}</span><span class="${l.status === 'sent' ? 'text-emerald-300' : 'text-rose-300'}">${escapeHtml(l.status)}</span></div>
              <div class="text-[#9c958e]">${escapeHtml(l.detail || '')}</div>
            </div>
          `).join('')}
        </div>
      </div>
    `;
    $('btnSaveWh')?.addEventListener('click', async () => {
      const { error } = await sb.rpc('admin_set_setting', {
        p_key: 'webhook',
        p_value: { url: $('whUrl').value.trim() }
      });
      if (error) { showToast('Gagal: ' + error.message); return; }
      showToast('Webhook disimpan');
      await loadAllData();
      renderAll();
    });
  }

  async function renderAdminBranding() {
    const el = $('admin-panel-branding');
    const logo = settingsCache.brand_logo || '';
    el.innerHTML = `
      <div class="surface-card p-4 space-y-3 text-xs">
        <div class="font-extrabold text-[#f4f1ec]">Logo Brand</div>
        ${logo ? `<img src="${escapeHtml(logo)}" class="logo-preview" alt="Logo">` : '<div class="text-[#9c958e]">Belum ada logo</div>'}
        <input type="text" id="logoUrl" class="field-input" placeholder="URL logo" value="${escapeHtml(logo)}">
        <button type="button" id="btnSaveLogo" class="btn-sand w-full py-2.5">Simpan Logo</button>
      </div>
    `;
    $('btnSaveLogo')?.addEventListener('click', async () => {
      const { error } = await sb.rpc('admin_set_setting', {
        p_key: 'brand_logo',
        p_value: $('logoUrl').value.trim()
      });
      if (error) { showToast('Gagal: ' + error.message); return; }
      showToast('Logo disimpan');
      await loadAllData();
      renderAll();
    });
  }

  // ===== BUY MODAL =====
  function openBuyModal(productId) {
    const prod = productsCache.find(p => p.id === productId);
    if (!prod) return;
    const u = currentProfile;
    let qty = prod.min_qty || 1;
    let method = 'saldo';
    let proofUrl = '';

    openModal(`Beli • ${prod.name}`, `
      <div class="space-y-3">
        <div class="flex items-center justify-between gap-2">
          <div>
            <div class="text-[#9c958e]">Jumlah</div>
            <div class="text-[10.5px] text-[#e6d5c1]">Min ${prod.min_qty}</div>
          </div>
          <div class="flex items-center gap-1.5">
            <button type="button" id="qtyDec" class="btn-ghost py-1 px-2.5">-</button>
            <span id="qtyNum" class="font-extrabold text-sm min-w-[24px] text-center">${qty}</span>
            <button type="button" id="qtyInc" class="btn-ghost py-1 px-2.5">+</button>
          </div>
        </div>
        <div class="grid grid-cols-2 gap-2">
          <button type="button" id="optQris" class="pay-choice">
            <div class="font-extrabold text-[#f4f1ec]">QRIS Manual</div>
            <div class="text-[10.5px] text-[#9c958e]">Upload bukti TF</div>
          </button>
          <button type="button" id="optSaldo" class="pay-choice active">
            <div class="font-extrabold text-[#f4f1ec]">Saldo Web</div>
            <div class="text-[10.5px] text-[#e6d5c3]">${formatIDR(u.balance)}</div>
          </button>
        </div>
        <div id="qrisArea" class="surface-card p-3 space-y-2 hidden">
          ${settingsCache.qris_image ? `<img src="${escapeHtml(settingsCache.qris_image)}" alt="QRIS" class="w-40 h-40 mx-auto rounded-xl bg-white p-1.5 object-contain">` : '<div class="text-[#9c958e]">QRIS belum diatur admin</div>'}
          <input type="file" id="buyProofInput" accept="image/*" class="field-input text-[11px]">
        </div>
        <div class="surface-card p-3 text-xs">
          <div class="flex justify-between"><span class="text-[#9c958e]">Total Bayar</span><span id="buyTotal" class="font-extrabold text-[#e6d5c3]">${formatIDR(prod.unit_price * qty)}</span></div>
        </div>
        <div class="flex gap-2">
          <button type="button" class="btn-ghost py-3 px-4" id="btnCancelBuy">Batal</button>
          <button type="button" id="btnConfirmBuy" class="btn-crimson flex-1 py-3">Konfirmasi</button>
        </div>
      </div>
    `);

    const refresh = () => {
      $('qtyNum').textContent = String(qty);
      $('buyTotal').textContent = formatIDR(prod.unit_price * qty);
    };

    $('qtyDec')?.addEventListener('click', () => { qty = Math.max(prod.min_qty, qty - 1); refresh(); });
    $('qtyInc')?.addEventListener('click', () => { qty = qty + 1; refresh(); });
    $('optQris')?.addEventListener('click', () => {
      method = 'qris';
      $('optQris').classList.add('active');
      $('optSaldo').classList.remove('active');
      $('qrisArea').classList.remove('hidden');
    });
    $('optSaldo')?.addEventListener('click', () => {
      method = 'saldo';
      $('optSaldo').classList.add('active');
      $('optQris').classList.remove('active');
      $('qrisArea').classList.add('hidden');
    });
    $('buyProofInput')?.addEventListener('change', async (e) => {
      const f = e.target.files?.[0];
      if (f) proofUrl = await readFileDataURL(f);
    });
    $('btnCancelBuy')?.addEventListener('click', closeModal);

    $('btnConfirmBuy')?.addEventListener('click', async () => {
      if (method === 'saldo') {
        const { data, error } = await sb.rpc('create_order_saldo', {
          p_product_id: productId, p_qty: qty
        });
        if (error) { showToast('Gagal: ' + error.message); return; }
        showToast('Order dibuat: ' + String(data).slice(0, 8));
      } else {
        if (!proofUrl) { showToast('Upload bukti TF dulu'); return; }
        const { data, error } = await sb.rpc('create_order_qris', {
          p_product_id: productId, p_qty: qty, p_proof_url: proofUrl
        });
        if (error) { showToast('Gagal: ' + error.message); return; }
        showToast('Bukti TF dikirim, menunggu admin');
      }
      closeModal();
      await refreshSession();
      await loadAllData();
      renderAll();
    });
  }

  // ===== TOP UP MODAL =====
  function openTopupModal() {
    let proofUrl = '';
    openModal('Top Up Saldo', `
      <div class="space-y-3">
        <div class="grid grid-cols-5 gap-1.5">
          <button type="button" class="btn-ghost py-2 text-[10.5px]" data-preset="5000">5rb</button>
          <button type="button" class="btn-ghost py-2 text-[10.5px]" data-preset="25000">25rb</button>
          <button type="button" class="btn-ghost py-2 text-[10.5px]" data-preset="50000">50rb</button>
          <button type="button" class="btn-ghost py-2 text-[10.5px]" data-preset="100000">100rb</button>
          <button type="button" class="btn-ghost py-2 text-[10.5px]" data-preset="250000">250rb</button>
        </div>
        <input type="number" id="topupAmt" class="field-input" value="5000" min="5000" step="1000">
        ${settingsCache.qris_image ? `<img src="${escapeHtml(settingsCache.qris_image)}" alt="QRIS" class="w-40 h-40 mx-auto rounded-xl bg-white p-1.5 object-contain">` : ''}
        <input type="file" id="topupProof" accept="image/*" class="field-input text-[11px]">
        <button type="button" id="btnConfirmTopup" class="btn-sand w-full py-3">Kirim Bukti Top Up</button>
      </div>
    `);
    document.querySelectorAll('[data-preset]').forEach(b => {
      b.addEventListener('click', () => { $('topupAmt').value = b.dataset.preset; });
    });
    $('topupProof')?.addEventListener('change', async (e) => {
      const f = e.target.files?.[0];
      if (f) proofUrl = await readFileDataURL(f);
    });
    $('btnConfirmTopup')?.addEventListener('click', async () => {
      const amt = Number($('topupAmt').value || 0);
      if (amt < 5000) { showToast('Minimal Rp 5.000'); return; }
      if (!proofUrl) { showToast('Upload bukti TF'); return; }
      const { error } = await sb.rpc('create_topup', { p_amount: amt, p_proof_url: proofUrl });
      if (error) { showToast('Gagal: ' + error.message); return; }
      showToast('Top up dikirim, menunggu admin');
      closeModal();
      await loadAllData();
      renderAll();
    });
  }

  // ===== RPC ACTIONS =====
  async function viewCredentials(orderId) {
    const { data, error } = await sb.rpc('get_order_credentials', { p_order_id: orderId });
    if (error) { showToast('Gagal: ' + error.message); return; }
    const text = (data || []).map(r => r.credential_payload).join('\n');
    openModal('Kredensial (.txt)', `
      <textarea class="field-input" rows="5" readonly>${escapeHtml(text)}</textarea>
      <button type="button" class="btn-sand w-full py-2.5 mt-2" id="btnCopyCred">Salin</button>
    `);
    $('btnCopyCred')?.addEventListener('click', () => copySafe(text));
  }

  async function approvePending(pendingId) {
    const { error } = await sb.rpc('admin_approve_pending', { p_pending_id: pendingId });
    if (error) { showToast('Gagal: ' + error.message); return; }
    showToast('Pending di-approve');
    await refreshSession();
    await loadAllData();
    renderAll();
  }

  async function rejectPending(pendingId) {
    const { error } = await sb.rpc('admin_reject_pending', { p_pending_id: pendingId });
    if (error) { showToast('Gagal: ' + error.message); return; }
    showToast('Pending ditolak');
    await refreshSession();
    await loadAllData();
    renderAll();
  }

  async function adjustBalance(userId, delta) {
    const { data, error } = await sb.rpc('admin_adjust_balance', {
      p_user_id: userId, p_delta: delta
    });
    if (error) { showToast('Gagal: ' + error.message); return; }
    showToast('Saldo: ' + formatIDR(data));
    await loadAllData();
    renderAll();
  }

  async function deleteProduct(productId) {
    if (!confirm('Hapus produk ini?')) return;
    const { error } = await sb.rpc('admin_delete_product', { p_id: productId });
    if (error) { showToast('Gagal: ' + error.message); return; }
    showToast('Produk dihapus');
    await loadAllData();
    renderAll();
  }

  // ===== MODAL =====
  function openModal(title, html) {
    const overlay = $('modalOverlay');
    if (!overlay) return;
    $('modalTitle').textContent = title;
    $('modalBody').innerHTML = html;
    overlay.classList.remove('hidden');
    overlay.setAttribute('aria-hidden', 'false');
    document.body.style.overflow = 'hidden';
    requestAnimationFrame(() => overlay.classList.add('is-open'));
  }

  function closeModal() {
    const overlay = $('modalOverlay');
    if (!overlay) return;
    overlay.classList.remove('is-open');
    overlay.setAttribute('aria-hidden', 'true');
    setTimeout(() => overlay.classList.add('hidden'), 320);
    document.body.style.overflow = '';
  }

  // ===== NAV =====
  function switchTab(tab) {
    if (tab === 'admin' && currentProfile?.role !== 'admin') tab = 'home';
    activeTab = tab;

    document.querySelectorAll('.view-panel').forEach(el => {
      const match = el.id === 'view-' + tab;
      el.classList.toggle('active', match);
      el.classList.toggle('hidden', !match);
    });
    document.querySelectorAll('.nav-item[data-tab]').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.tab === tab);
    });
    renderAll();
  }

  function switchAdminTab(sub) {
    activeAdminTab = sub;
    document.querySelectorAll('#adminSubTabs .admin-tab-btn').forEach(b => {
      b.classList.toggle('active', b.dataset.adminTab === sub);
    });
    ['overview','payments','customers','products','announcements','qris','webhook','branding'].forEach(p => {
      const panel = $('admin-panel-' + p);
      if (panel) panel.classList.toggle('hidden', p !== sub);
    });
    renderAdminPanels();
  }

  // ===== EVENTS =====
  function bindEvents() {
    $('authTabLogin')?.addEventListener('click', () => {
      $('authTabLogin').classList.add('active');
      $('authTabRegister').classList.remove('active');
      $('authLoginForm').classList.remove('hidden');
      $('authRegisterForm').classList.add('hidden');
    });

    $('authTabRegister')?.addEventListener('click', () => {
      $('authTabRegister').classList.add('active');
      $('authTabLogin').classList.remove('active');
      $('authRegisterForm').classList.remove('hidden');
      $('authLoginForm').classList.add('hidden');
    });

    $('authLoginForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      await doLogin($('loginIdent').value.trim(), $('loginPass').value);
    });

    $('authRegisterForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      await doRegister($('regUsername').value.trim(), $('regPass').value, $('regEmail').value.trim());
    });

    document.querySelectorAll('.nav-item[data-tab]').forEach(btn => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    document.querySelectorAll('#adminSubTabs .admin-tab-btn').forEach(btn => {
      btn.addEventListener('click', () => switchAdminTab(btn.dataset.adminTab));
    });

    $('btnLogout')?.addEventListener('click', doLogout);

    $('searchInput')?.addEventListener('input', (e) => {
      searchQuery = e.target.value;
      renderCatalog();
    });

    $('folderPills')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-folder]');
      if (!btn) return;
      activeFolder = btn.dataset.folder;
      renderFolders();
      renderCatalog();
    });

    $('btnSyncBalance')?.addEventListener('click', async () => {
      await refreshSession();
      renderAll();
      showToast('Saldo disinkronkan');
    });

    $('btnOpenTopup')?.addEventListener('click', openTopupModal);
    $('modalClose')?.addEventListener('click', closeModal);

    document.body.addEventListener('click', async (e) => {
      const buyBtn = e.target.closest('[data-buy-id]');
      if (buyBtn) { openBuyModal(buyBtn.dataset.buyId); return; }

      const credBtn = e.target.closest('[data-view-cred]');
      if (credBtn) { await viewCredentials(credBtn.dataset.viewCred); return; }

      const proofUrlBtn = e.target.closest('[data-view-proof-url]');
      if (proofUrlBtn) {
        openModal('Bukti TF', `<img src="${escapeHtml(proofUrlBtn.dataset.viewProofUrl)}" class="w-full rounded-xl" alt="Bukti TF">`);
        return;
      }

      const acceptPendingBtn = e.target.closest('[data-accept-pending]');
      if (acceptPendingBtn) { await approvePending(acceptPendingBtn.dataset.acceptPending); return; }

      const rejectPendingBtn = e.target.closest('[data-reject-pending]');
      if (rejectPendingBtn) { await rejectPending(rejectPendingBtn.dataset.rejectPending); return; }

      const balBtn = e.target.closest('[data-bal-id]');
      if (balBtn) {
        await adjustBalance(balBtn.dataset.balId, parseInt(balBtn.dataset.delta, 10));
        return;
      }

      const editProdBtn = e.target.closest('[data-edit-prod]');
      if (editProdBtn) { openProductModal(editProdBtn.dataset.editProd); return; }

      const deleteProdBtn = e.target.closest('[data-delete-prod]');
      if (deleteProdBtn) { await deleteProduct(deleteProdBtn.dataset.deleteProd); return; }

      const adminShortcut = e.target.closest('#btnProfileAdminShortcut');
      if (adminShortcut) { switchTab('admin'); return; }
    });
  }

  // ===== BOOT =====
  async function boot() {
    bindEvents();
    await refreshSession();

    if (currentUser) {
      await loadAllData();
      renderAll();
      switchTab(currentProfile?.role === 'admin' ? 'admin' : 'home');
    }

    const splash = $('splashScreen');
    setTimeout(() => {
      splash?.classList.add('is-leaving');
      setTimeout(() => splash?.classList.add('hidden'), 500);
    }, 1550);

    sb.auth.onAuthStateChange(async (event) => {
      if (event === 'SIGNED_OUT') {
        currentUser = null; currentProfile = null;
        syncAuthGate();
      } else if (event === 'SIGNED_IN' || event === 'TOKEN_REFRESHED') {
        await refreshSession();
        await loadAllData();
        renderAll();
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();