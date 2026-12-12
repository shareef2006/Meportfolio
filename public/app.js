(() => {
  const DB_NAME = 'personal-portfolio-db';
  const DB_VERSION = 1;
  const STORE_STATE = 'state';
  const THEME_KEY = 'portfolio-theme';
  const PROFILE_BACKUP_KEY = 'portfolio-profile-meta';
  const FALLBACK_KEY = 'portfolio-fallback-state';
  const API_PORTFOLIO = '/api/portfolio';
  const API_IMAGES = '/api/images';

  const DEFAULT_PROFILE = {
    firstName: '',
    lastName: '',
    age: '',
    bio: '',
    phone: '',
    email: '',
    address: '',
    avatarDataUrl: '',
  };

  const DEFAULT_WORKS = [];

  let state = {
    profile: { ...DEFAULT_PROFILE },
    works: [...DEFAULT_WORKS],
  };

  let activeCategory = 'ทั้งหมด';
  let draftAvatarDataUrl = '';
  let draftWorkImages = [];
  let activeDetailWorkId = null;
  let activeGalleryIndex = 0;
  let toastTimer = null;
  let autoSaveTimer = null;
  let pendingSaveFn = null;
  let isSaving = false;
  let lastLocalUpdatedAt = 0;
  let cloudAvailable = null; // null = unknown, true = Netlify Blobs active, false = local fallback
  const syncChannel = 'BroadcastChannel' in window ? new BroadcastChannel('portfolio-sync') : null;

  function hasMeaningfulData(data) {
    if (!data) return false;
    const p = data.profile || {};
    const hasProfile = Boolean(
      p.firstName || p.lastName || p.age || p.bio || p.phone || p.email || p.address || p.avatarDataUrl
    );
    return hasProfile || (Array.isArray(data.works) && data.works.length > 0);
  }

  function dataUrlToBlob(dataUrl) {
    const [header, base64] = dataUrl.split(',');
    const mimeMatch = header.match(/data:([^;]+)/);
    const mime = mimeMatch ? mimeMatch[1] : 'image/webp';
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new Blob([bytes], { type: mime });
  }

  async function uploadImageToCloud(dataUrl) {
    if (!cloudAvailable || !dataUrl.startsWith('data:image/')) return dataUrl;
    const blob = dataUrlToBlob(dataUrl);
    const res = await fetch(API_IMAGES, {
      method: 'POST',
      headers: { 'content-type': blob.type || 'image/webp' },
      body: blob,
    });
    if (!res.ok) throw new Error('อัปโหลดรูปขึ้นคลาวด์ไม่สำเร็จ');
    const json = await res.json();
    return json.url || dataUrl;
  }

  function deleteCloudImage(url) {
    if (!cloudAvailable || typeof url !== 'string' || !url.startsWith('/api/images/')) return;
    fetch(url, { method: 'DELETE' }).catch(() => {});
  }

  function writeProfileBackupSync(updatedAt) {
    try {
      const { avatarDataUrl, ...meta } = state.profile;
      localStorage.setItem(PROFILE_BACKUP_KEY, JSON.stringify({ meta, updatedAt }));
    } catch {
      // Ignore quota errors on backup
    }
  }

  function isAnyDialogOpen() {
    return Boolean(document.querySelector('dialog[open]'));
  }

  function updateSaveStatus(label) {
    const el = document.getElementById('saveStatus');
    if (el) el.textContent = label;
  }

  function formatNowTime() {
    return new Date().toLocaleTimeString('th-TH', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  }

  // ---------- IndexedDB persistence ----------
  function openDatabase() {
    return new Promise((resolve, reject) => {
      if (!('indexedDB' in window)) {
        reject(new Error('IndexedDB unavailable'));
        return;
      }
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_STATE)) {
          db.createObjectStore(STORE_STATE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function loadLocalState() {
    let saved = null;
    try {
      const db = await openDatabase();
      saved = await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_STATE, 'readonly');
        const store = tx.objectStore(STORE_STATE);
        const req = store.get('portfolio');
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    } catch {
      // IndexedDB unavailable
    }

    if (!saved) {
      try {
        const raw = localStorage.getItem(FALLBACK_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed?.profile && Array.isArray(parsed?.works)) saved = parsed;
        }
      } catch {
        // Ignore parse errors
      }
    }

    return saved;
  }

  async function saveLocalOnly(payload) {
    writeProfileBackupSync(payload.updatedAt);
    try {
      const db = await openDatabase();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_STATE, 'readwrite');
        const store = tx.objectStore(STORE_STATE);
        const req = store.put(payload, 'portfolio');
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
      });
    } catch {
      // Ignore IndexedDB errors
    }
    try {
      localStorage.setItem(FALLBACK_KEY, JSON.stringify(payload));
    } catch {
      // Large images exceed localStorage quota; IndexedDB/cloud holds them
    }
  }

  async function loadState() {
    const localSaved = await loadLocalState();

    // 1) Try loading authoritative state from Netlify Blobs cloud
    try {
      const res = await fetch(API_PORTFOLIO, { cache: 'no-store' });
      if (res.ok) {
        cloudAvailable = true;
        const remote = await res.json();
        const remoteHasData = hasMeaningfulData(remote);
        const localHasData = hasMeaningfulData(localSaved);

        if (remoteHasData || !localHasData) {
          state = {
            profile: { ...DEFAULT_PROFILE, ...(remote?.profile || {}) },
            works: Array.isArray(remote?.works) ? remote.works : [],
          };
          lastLocalUpdatedAt = Number(remote?.updatedAt || Date.now());
          await saveLocalOnly({ ...state, updatedAt: lastLocalUpdatedAt });
          updateSaveStatus(
            remote?.updatedAt
              ? `ซิงก์คลาวด์แล้ว (${new Date(remote.updatedAt).toLocaleTimeString('th-TH', {
                  hour: '2-digit',
                  minute: '2-digit',
                })})`
              : 'เชื่อมต่อคลาวด์พร้อมใช้งาน'
          );
          return;
        }

        // Cloud is empty while local browser has existing real data -> migrate up once
        state = {
          profile: { ...DEFAULT_PROFILE, ...localSaved.profile },
          works: Array.isArray(localSaved.works) ? localSaved.works : [],
        };
        await saveState({ silent: true });
        return;
      }
      cloudAvailable = false;
    } catch {
      cloudAvailable = false;
    }

    // 2) Offline / local file fallback
    if (localSaved && localSaved.profile && Array.isArray(localSaved.works)) {
      state = {
        profile: { ...DEFAULT_PROFILE, ...localSaved.profile },
        works: localSaved.works,
      };
      lastLocalUpdatedAt = Number(localSaved.updatedAt || 0);
    }

    try {
      const rawMeta = localStorage.getItem(PROFILE_BACKUP_KEY);
      if (rawMeta) {
        const parsedMeta = JSON.parse(rawMeta);
        if (parsedMeta?.meta && Number(parsedMeta.updatedAt || 0) > lastLocalUpdatedAt) {
          state.profile = { ...state.profile, ...parsedMeta.meta };
          lastLocalUpdatedAt = Number(parsedMeta.updatedAt || 0);
        }
      }
    } catch {
      // Ignore parse errors
    }

    updateSaveStatus('โหมดในเครื่อง (ออฟไลน์)');
  }

  async function saveState(options = {}) {
    const updatedAt = Date.now();
    lastLocalUpdatedAt = updatedAt;
    const payload = {
      ...state,
      updatedAt,
    };

    // Write local snapshot immediately for instant safety
    await saveLocalOnly(payload);

    isSaving = true;
    try {
      if (cloudAvailable) {
        const bodyText = JSON.stringify(payload);
        const res = await fetch(API_PORTFOLIO, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: bodyText,
          keepalive: bodyText.length < 60000,
        });
        if (!res.ok) throw new Error('บันทึกขึ้นคลาวด์ไม่สำเร็จ');
        updateSaveStatus(`บันทึกบนคลาวด์แล้ว ${formatNowTime()}`);
      } else {
        updateSaveStatus(`บันทึกในเครื่องแล้ว ${formatNowTime()}`);
      }

      if (!options.silent) {
        if (syncChannel) syncChannel.postMessage({ type: 'updated', updatedAt });
        try {
          localStorage.setItem('portfolio-sync-ping', String(updatedAt));
        } catch {
          // Ignore storage ping errors
        }
      }
    } catch {
      updateSaveStatus('บันทึกคลาวด์ไม่สำเร็จ (เก็บในเครื่องไว้แล้ว)');
      showToast('บันทึกขึ้นคลาวด์ไม่สำเร็จ กรุณาลองอีกครั้งเมื่อมีอินเทอร์เน็ต');
    } finally {
      isSaving = false;
    }
  }

  function scheduleRealtimeSave(callback) {
    // Immediately backup text fields synchronously before the async IndexedDB write
    writeProfileBackupSync(Date.now());
    updateSaveStatus('กำลังบันทึก...');
    pendingSaveFn = callback;
    clearTimeout(autoSaveTimer);
    autoSaveTimer = setTimeout(async () => {
      autoSaveTimer = null;
      const fn = pendingSaveFn;
      pendingSaveFn = null;
      if (fn) await fn();
    }, 100);
  }

  function flushPendingSave() {
    writeProfileBackupSync(Date.now());
    if (autoSaveTimer) {
      clearTimeout(autoSaveTimer);
      autoSaveTimer = null;
    }
    if (pendingSaveFn) {
      const fn = pendingSaveFn;
      pendingSaveFn = null;
      fn();
    }
  }

  async function refreshFromStorage() {
    // Never overwrite unsaved edits or an actively open modal
    if (isSaving || autoSaveTimer || pendingSaveFn || isAnyDialogOpen()) return;
    await loadState();
    renderProfile();
    renderWorks();
  }

  // ---------- Image compression helper ----------
  function compressImageFile(file, maxWidth = 1400, quality = 0.82) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('อ่านไฟล์รูปไม่สำเร็จ'));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => reject(new Error('ไฟล์นี้ไม่ใช่รูปภาพที่รองรับ'));
        img.onload = () => {
          const scale = Math.min(1, maxWidth / Math.max(img.width, img.height));
          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(img.width * scale));
          canvas.height = Math.max(1, Math.round(img.height * scale));
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          resolve(canvas.toDataURL('image/webp', quality));
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  // ---------- Toast ----------
  function showToast(message) {
    const toast = document.getElementById('toast');
    toast.textContent = message;
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.hidden = true;
    }, 2600);
  }

  // ---------- Theme ----------
  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem(THEME_KEY, theme);
  }

  function initTheme() {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === 'dark' || saved === 'light') {
      applyTheme(saved);
    } else if (window.matchMedia('(prefers-color-scheme: dark)').matches) {
      applyTheme('dark');
    }
  }

  // ---------- Dialog helpers (with closedby fallback) ----------
  function initDialogs() {
    const dialogs = document.querySelectorAll('dialog');
    const supportsClosedBy = 'closedBy' in HTMLDialogElement.prototype;

    dialogs.forEach((dialog) => {
      if (!supportsClosedBy) {
        dialog.addEventListener('click', (event) => {
          if (event.target !== dialog) return;
          const rect = dialog.getBoundingClientRect();
          const isDialogContent =
            rect.top <= event.clientY &&
            event.clientY <= rect.top + rect.height &&
            rect.left <= event.clientX &&
            event.clientX <= rect.left + rect.width;
          if (!isDialogContent) dialog.close();
        });
      }
    });

    document.querySelectorAll('[data-close-dialog]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = document.getElementById(btn.dataset.closeDialog);
        if (target) target.close();
      });
    });
  }

  // ---------- Post-interaction ARIA validation sync ----------
  function initValidationAria() {
    const linkError = (el, shown) => {
      const errorId = el.dataset.error;
      if (!errorId) return;
      const ids = (el.getAttribute('aria-describedby') || '')
        .split(/\s+/)
        .filter((id) => id && id !== errorId);
      if (shown) ids.push(errorId);
      if (ids.length) el.setAttribute('aria-describedby', ids.join(' '));
      else el.removeAttribute('aria-describedby');
    };

    const flagged = new WeakSet();
    const syncAria = (el) => {
      if (!el || !el.matches?.('input, select, textarea')) return;
      const supportsUserInvalid = CSS.supports('selector(:user-invalid)');
      const invalid = supportsUserInvalid
        ? el.matches(':user-invalid')
        : el.classList.contains('user-invalid-fallback');
      if (invalid) {
        el.setAttribute('aria-invalid', 'true');
        linkError(el, true);
        flagged.add(el);
      } else if (flagged.has(el) || el.getAttribute('aria-invalid') !== 'true') {
        el.setAttribute('aria-invalid', 'false');
        linkError(el, false);
        flagged.delete(el);
      }
    };

    document.querySelectorAll('input, select, textarea').forEach((el) => syncAria(el));
    document.addEventListener('blur', (e) => syncAria(e.target), true);
    document.addEventListener('input', (e) => {
      if (e.target.hasAttribute?.('aria-invalid')) syncAria(e.target);
    });
    document.addEventListener('change', (e) => syncAria(e.target), true);
    document.addEventListener('invalid', (e) => syncAria(e.target), true);
    document.addEventListener(
      'reset',
      (e) => {
        setTimeout(() => [...e.target.elements].forEach((el) => syncAria(el)));
      },
      true
    );
  }

  // ---------- Render Profile & Contact ----------
  function renderProfile() {
    const p = state.profile;
    const fullName = `${p.firstName || ''} ${p.lastName || ''}`.trim();

    document.getElementById('brandName').textContent = fullName || 'My Portfolio';
    document.getElementById('heroFullName').textContent = fullName || 'ยังไม่ได้ระบุชื่อ';
    document.getElementById('displayFirstName').textContent = p.firstName || '—';
    document.getElementById('displayLastName').textContent = p.lastName || '—';
    document.getElementById('displayAge').textContent = p.age ? String(p.age) : '—';
    document.getElementById('profileBio').textContent =
      p.bio || 'ยังไม่มีคำแนะนำตัว กดปุ่ม "แก้ไขข้อมูลส่วนตัว" เพื่อเพิ่มข้อมูลของคุณ';

    const profileImg = document.getElementById('profileImage');
    const avatarPlaceholder = document.getElementById('avatarPlaceholder');
    if (p.avatarDataUrl) {
      profileImg.src = p.avatarDataUrl;
      profileImg.hidden = false;
      avatarPlaceholder.hidden = true;
    } else {
      profileImg.removeAttribute('src');
      profileImg.hidden = true;
      avatarPlaceholder.hidden = false;
    }

    const phoneLink = document.getElementById('displayPhoneLink');
    phoneLink.textContent = p.phone || 'ยังไม่ได้ระบุ';
    phoneLink.href = p.phone ? `tel:${p.phone.replace(/[^\d+]/g, '')}` : '#contact';

    const emailLink = document.getElementById('displayEmailLink');
    emailLink.textContent = p.email || 'ยังไม่ได้ระบุ';
    emailLink.href = p.email ? `mailto:${p.email}` : '#contact';

    document.getElementById('displayAddress').textContent = p.address || 'ยังไม่ได้ระบุ';
  }

  // ---------- Render Works & Filters ----------
  function getCategories() {
    const cats = new Set(['ทั้งหมด']);
    state.works.forEach((w) => {
      if (w.category && w.category.trim()) cats.add(w.category.trim());
    });
    return [...cats];
  }

  function renderCategoryFilters() {
    const container = document.getElementById('categoryFilters');
    const categories = getCategories();
    if (!categories.includes(activeCategory)) activeCategory = 'ทั้งหมด';

    container.innerHTML = '';
    categories.forEach((cat) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `filter-pill${cat === activeCategory ? ' is-active' : ''}`;
      btn.textContent = cat;
      btn.setAttribute('aria-pressed', String(cat === activeCategory));
      btn.addEventListener('click', () => {
        activeCategory = cat;
        renderWorks();
      });
      container.appendChild(btn);
    });
  }

  function renderWorks() {
    renderCategoryFilters();

    const grid = document.getElementById('worksGrid');
    const emptyState = document.getElementById('worksEmptyState');
    const countEl = document.getElementById('worksCount');

    const filtered = state.works.filter((w) =>
      activeCategory === 'ทั้งหมด' ? true : (w.category || '').trim() === activeCategory
    );

    countEl.textContent = `${filtered.length} ผลงาน`;
    grid.innerHTML = '';

    if (filtered.length === 0) {
      emptyState.hidden = false;
      return;
    }

    emptyState.hidden = true;

    filtered.forEach((work) => {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'work-card';
      card.addEventListener('click', () => openWorkDetail(work.id));

      const media = document.createElement('div');
      media.className = 'work-card-media';

      if (work.images && work.images.length > 0) {
        const img = document.createElement('img');
        img.src = work.images[0];
        img.alt = work.title;
        img.loading = 'lazy';
        media.appendChild(img);

        if (work.images.length > 1) {
          const countBadge = document.createElement('span');
          countBadge.className = 'photo-count-badge';
          countBadge.textContent = `${work.images.length} รูป`;
          media.appendChild(countBadge);
        }
      } else {
        const placeholder = document.createElement('div');
        placeholder.className = 'work-card-placeholder';
        placeholder.innerHTML = `
          <svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <rect width="18" height="18" x="3" y="3" rx="2" ry="2"></rect>
            <circle cx="9" cy="9" r="2"></circle>
            <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"></path>
          </svg>
          <span>ยังไม่มีรูปภาพ · คลิกเพื่อเพิ่ม</span>
        `;
        media.appendChild(placeholder);
      }

      const body = document.createElement('div');
      body.className = 'work-card-body';

      const meta = document.createElement('div');
      meta.className = 'work-card-meta';

      if (work.category) {
        const badge = document.createElement('span');
        badge.className = 'badge';
        badge.textContent = work.category;
        meta.appendChild(badge);
      }

      if (work.date) {
        const dateEl = document.createElement('span');
        dateEl.className = 'work-card-date';
        dateEl.textContent = work.date;
        meta.appendChild(dateEl);
      }

      const title = document.createElement('h3');
      title.className = 'work-card-title';
      title.textContent = work.title;

      const desc = document.createElement('p');
      desc.className = 'work-card-desc';
      desc.textContent = work.description || 'ยังไม่มีคำอธิบายผลงาน';

      const footer = document.createElement('span');
      footer.className = 'work-card-footer';
      footer.textContent = 'ดูรายละเอียด / จัดการรูป →';

      if (work.category || work.date) body.appendChild(meta);
      body.append(title, desc, footer);
      card.append(media, body);
      grid.appendChild(card);
    });
  }

  // ---------- Profile Dialog ----------
  function syncModalAvatarPreview() {
    const img = document.getElementById('modalAvatarImg');
    const fallback = document.getElementById('modalAvatarFallback');
    const removeBtn = document.getElementById('removeProfileImgBtn');
    if (draftAvatarDataUrl) {
      img.src = draftAvatarDataUrl;
      img.hidden = false;
      fallback.hidden = true;
      removeBtn.disabled = false;
    } else {
      img.removeAttribute('src');
      img.hidden = true;
      fallback.hidden = false;
      removeBtn.disabled = true;
    }
  }

  function openProfileDialog() {
    const p = state.profile;
    document.getElementById('profileForm').reset();
    document.getElementById('inputFirstName').value = p.firstName || '';
    document.getElementById('inputLastName').value = p.lastName || '';
    document.getElementById('inputAge').value = p.age || '';
    document.getElementById('inputBio').value = p.bio || '';
    draftAvatarDataUrl = p.avatarDataUrl || '';
    syncModalAvatarPreview();
    document.getElementById('profileDialog').showModal();
  }

  function openContactDialog() {
    const p = state.profile;
    document.getElementById('contactForm').reset();
    document.getElementById('inputPhone').value = p.phone || '';
    document.getElementById('inputEmail').value = p.email || '';
    document.getElementById('inputAddress').value = p.address || '';
    document.getElementById('contactDialog').showModal();
  }

  // ---------- Work Add/Edit Dialog ----------
  function renderDraftWorkPreviews() {
    const container = document.getElementById('workImagePreviews');
    container.innerHTML = '';
    draftWorkImages.forEach((src, index) => {
      const item = document.createElement('div');
      item.className = 'upload-preview-item';

      const img = document.createElement('img');
      img.src = src;
      img.alt = `รูปตัวอย่างที่ ${index + 1}`;

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'preview-remove-btn';
      removeBtn.setAttribute('aria-label', `ลบรูปที่ ${index + 1}`);
      removeBtn.textContent = '×';
      removeBtn.addEventListener('click', () => {
        const [removed] = draftWorkImages.splice(index, 1);
        deleteCloudImage(removed);
        renderDraftWorkPreviews();
        syncEditingWorkRealtime();
      });

      item.append(img, removeBtn);
      container.appendChild(item);
    });
  }

  function openWorkDialog(workToEdit = null) {
    const form = document.getElementById('workForm');
    form.reset();

    if (workToEdit) {
      document.getElementById('workDialogTitle').textContent = 'แก้ไขผลงาน';
      document.getElementById('saveWorkSubmitBtn').textContent = 'บันทึกการแก้ไข';
      document.getElementById('workId').value = workToEdit.id;
      document.getElementById('workTitle').value = workToEdit.title || '';
      document.getElementById('workCategory').value = workToEdit.category || '';
      document.getElementById('workDate').value = workToEdit.date || '';
      document.getElementById('workDescription').value = workToEdit.description || '';
      draftWorkImages = [...(workToEdit.images || [])];
    } else {
      document.getElementById('workDialogTitle').textContent = 'เพิ่มผลงานใหม่';
      document.getElementById('saveWorkSubmitBtn').textContent = 'บันทึกผลงาน';
      document.getElementById('workId').value = '';
      document.getElementById('workDate').value = String(new Date().getFullYear());
      draftWorkImages = [];
    }

    renderDraftWorkPreviews();
    document.getElementById('workDialog').showModal();
  }

  function syncEditingWorkRealtime() {
    const id = document.getElementById('workId').value;
    if (!id) return;
    const idx = state.works.findIndex((w) => w.id === id);
    if (idx === -1) return;
    state.works[idx] = {
      ...state.works[idx],
      title: document.getElementById('workTitle').value.trim(),
      category: document.getElementById('workCategory').value.trim(),
      date: document.getElementById('workDate').value.trim(),
      description: document.getElementById('workDescription').value.trim(),
      images: [...draftWorkImages],
    };
    renderWorks();
    scheduleRealtimeSave(() => saveState());
  }

  async function addFilesToDraftWork(fileList) {
    const files = [...fileList].filter((f) => f.type.startsWith('image/'));
    if (files.length === 0) return;

    showToast('กำลังอัปโหลดรูปภาพ...');
    for (const file of files) {
      try {
        const dataUrl = await compressImageFile(file);
        const storedUrl = await uploadImageToCloud(dataUrl);
        draftWorkImages.push(storedUrl);
      } catch (err) {
        showToast(err.message || 'ไม่สามารถเพิ่มรูปนี้ได้');
      }
    }
    renderDraftWorkPreviews();
    syncEditingWorkRealtime();
    showToast(`เพิ่มรูปภาพแล้ว ${files.length} รูป`);
  }

  // ---------- Work Detail / Gallery Dialog ----------
  function renderDetailGallery() {
    const work = state.works.find((w) => w.id === activeDetailWorkId);
    if (!work) return;

    const images = work.images || [];
    const mainImg = document.getElementById('galleryMainImage');
    const emptyEl = document.getElementById('galleryEmpty');
    const prevBtn = document.getElementById('galleryPrevBtn');
    const nextBtn = document.getElementById('galleryNextBtn');
    const counter = document.getElementById('galleryCounter');
    const thumbs = document.getElementById('galleryThumbs');

    thumbs.innerHTML = '';

    if (images.length === 0) {
      mainImg.hidden = true;
      mainImg.removeAttribute('src');
      emptyEl.hidden = false;
      prevBtn.hidden = true;
      nextBtn.hidden = true;
      counter.hidden = true;
      return;
    }

    activeGalleryIndex = ((activeGalleryIndex % images.length) + images.length) % images.length;
    mainImg.src = images[activeGalleryIndex];
    mainImg.alt = `${work.title} — รูปที่ ${activeGalleryIndex + 1}`;
    mainImg.hidden = false;
    emptyEl.hidden = true;

    const hasMultiple = images.length > 1;
    prevBtn.hidden = !hasMultiple;
    nextBtn.hidden = !hasMultiple;
    counter.hidden = false;
    counter.textContent = `${activeGalleryIndex + 1} / ${images.length}`;

    images.forEach((src, index) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `thumb-btn${index === activeGalleryIndex ? ' is-active' : ''}`;
      btn.setAttribute('aria-label', `ดูรูปที่ ${index + 1}`);
      const img = document.createElement('img');
      img.src = src;
      img.alt = '';
      btn.appendChild(img);
      btn.addEventListener('click', () => {
        activeGalleryIndex = index;
        renderDetailGallery();
      });
      thumbs.appendChild(btn);
    });
  }

  function openWorkDetail(workId) {
    const work = state.works.find((w) => w.id === workId);
    if (!work) return;

    activeDetailWorkId = workId;
    activeGalleryIndex = 0;

    document.getElementById('detailTitle').textContent = work.title;
    const catEl = document.getElementById('detailCategory');
    catEl.textContent = work.category || '';
    catEl.hidden = !work.category;

    const dateEl = document.getElementById('detailDate');
    dateEl.textContent = work.date || '';
    dateEl.hidden = !work.date;

    document.getElementById('detailDescription').textContent =
      work.description || 'ยังไม่มีคำอธิบายผลงาน กดปุ่ม "แก้ไขผลงาน / คำอธิบาย" เพื่อเพิ่มข้อความได้เลย';

    renderDetailGallery();
    document.getElementById('workDetailDialog').showModal();
  }

  // ---------- Event Binding ----------
  function bindEvents() {
    document.getElementById('themeToggle').addEventListener('click', () => {
      const current = document.documentElement.getAttribute('data-theme');
      applyTheme(current === 'dark' ? 'light' : 'dark');
    });

    // Profile / Contact modal triggers
    document.getElementById('editProfileBtn').addEventListener('click', openProfileDialog);
    document.getElementById('editContactBtn').addEventListener('click', openContactDialog);

    document.getElementById('pickProfileImageBtn').addEventListener('click', () => {
      document.getElementById('profileImageInput').click();
    });

    document.getElementById('profileImageInput').addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        showToast('กำลังอัปโหลดรูปโปรไฟล์...');
        const previousAvatar = state.profile.avatarDataUrl;
        const dataUrl = await compressImageFile(file, 900, 0.86);
        draftAvatarDataUrl = await uploadImageToCloud(dataUrl);
        state.profile.avatarDataUrl = draftAvatarDataUrl;
        await saveState();
        if (previousAvatar && previousAvatar !== draftAvatarDataUrl) {
          deleteCloudImage(previousAvatar);
        }
        syncModalAvatarPreview();
        renderProfile();
        showToast('อัปเดตรูปโปรไฟล์เรียบร้อย');
      } catch (err) {
        showToast(err.message);
      }
      e.target.value = '';
    });

    document.getElementById('removeProfileImgBtn').addEventListener('click', async () => {
      const previousAvatar = state.profile.avatarDataUrl;
      draftAvatarDataUrl = '';
      state.profile.avatarDataUrl = '';
      await saveState();
      deleteCloudImage(previousAvatar);
      syncModalAvatarPreview();
      renderProfile();
      showToast('ลบรูปโปรไฟล์เรียบร้อย');
    });

    // Real-time auto-save while typing in Profile form
    document.getElementById('profileForm').addEventListener('input', () => {
      const firstName = document.getElementById('inputFirstName').value.trim();
      const lastName = document.getElementById('inputLastName').value.trim();
      const ageRaw = document.getElementById('inputAge').value.trim();
      const bio = document.getElementById('inputBio').value.trim();
      state.profile = {
        ...state.profile,
        firstName,
        lastName,
        age: ageRaw ? Number(ageRaw) : '',
        bio,
        avatarDataUrl: draftAvatarDataUrl,
      };
      renderProfile();
      scheduleRealtimeSave(() => saveState());
    });

    document.getElementById('profileForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const form = e.target;
      if (!form.checkValidity()) {
        const firstInvalid = form.querySelector(':invalid');
        firstInvalid?.focus();
        return;
      }

      clearTimeout(autoSaveTimer);
      state.profile = {
        ...state.profile,
        firstName: document.getElementById('inputFirstName').value.trim(),
        lastName: document.getElementById('inputLastName').value.trim(),
        age: Number(document.getElementById('inputAge').value),
        bio: document.getElementById('inputBio').value.trim(),
        avatarDataUrl: draftAvatarDataUrl,
      };

      await saveState();
      renderProfile();
      document.getElementById('profileDialog').close();
      showToast('บันทึกข้อมูลส่วนตัวเรียบร้อย');
    });

    // Real-time auto-save while typing in Contact form
    document.getElementById('contactForm').addEventListener('input', () => {
      state.profile = {
        ...state.profile,
        phone: document.getElementById('inputPhone').value.trim(),
        email: document.getElementById('inputEmail').value.trim(),
        address: document.getElementById('inputAddress').value.trim(),
      };
      renderProfile();
      scheduleRealtimeSave(() => saveState());
    });

    document.getElementById('contactForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const form = e.target;
      if (!form.checkValidity()) {
        const firstInvalid = form.querySelector(':invalid');
        firstInvalid?.focus();
        return;
      }

      state.profile = {
        ...state.profile,
        phone: document.getElementById('inputPhone').value.trim(),
        email: document.getElementById('inputEmail').value.trim(),
        address: document.getElementById('inputAddress').value.trim(),
      };

      await saveState();
      renderProfile();
      document.getElementById('contactDialog').close();
      showToast('บันทึกช่องทางติดต่อเรียบร้อย');
    });

    // Work modal triggers
    document.getElementById('addWorkBtn').addEventListener('click', () => openWorkDialog());
    document.getElementById('emptyAddWorkBtn').addEventListener('click', () => openWorkDialog());

    // Dropzone & file input for work images
    const dropzone = document.getElementById('imageDropzone');
    const workImagesInput = document.getElementById('workImagesInput');

    workImagesInput.addEventListener('click', (e) => e.stopPropagation());
    dropzone.addEventListener('click', (e) => {
      if (e.target === workImagesInput) return;
      workImagesInput.click();
    });
    dropzone.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        workImagesInput.click();
      }
    });
    dropzone.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropzone.classList.add('is-dragover');
    });
    dropzone.addEventListener('dragleave', () => dropzone.classList.remove('is-dragover'));
    dropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      dropzone.classList.remove('is-dragover');
      if (e.dataTransfer?.files?.length) addFilesToDraftWork(e.dataTransfer.files);
    });
    workImagesInput.addEventListener('change', (e) => {
      if (e.target.files?.length) addFilesToDraftWork(e.target.files);
      e.target.value = '';
    });

    // Real-time auto-save when editing an existing work
    document.getElementById('workForm').addEventListener('input', () => {
      syncEditingWorkRealtime();
    });

    // Save Work Form
    document.getElementById('workForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const form = e.target;
      if (!form.checkValidity()) {
        const firstInvalid = form.querySelector(':invalid');
        firstInvalid?.focus();
        return;
      }

      const id = document.getElementById('workId').value;
      const payload = {
        title: document.getElementById('workTitle').value.trim(),
        category: document.getElementById('workCategory').value.trim(),
        date: document.getElementById('workDate').value.trim(),
        description: document.getElementById('workDescription').value.trim(),
        images: [...draftWorkImages],
      };

      if (id) {
        const idx = state.works.findIndex((w) => w.id === id);
        if (idx !== -1) {
          state.works[idx] = { ...state.works[idx], ...payload };
        }
        showToast('อัปเดตผลงานเรียบร้อย');
      } else {
        state.works.unshift({
          id: `work-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          createdAt: Date.now(),
          ...payload,
        });
        showToast('เพิ่มผลงานใหม่เรียบร้อย');
      }

      await saveState();
      renderWorks();
      document.getElementById('workDialog').close();
    });

    // Detail dialog controls
    document.getElementById('galleryPrevBtn').addEventListener('click', () => {
      activeGalleryIndex -= 1;
      renderDetailGallery();
    });
    document.getElementById('galleryNextBtn').addEventListener('click', () => {
      activeGalleryIndex += 1;
      renderDetailGallery();
    });

    document.getElementById('quickAddWorkImages').addEventListener('change', async (e) => {
      const work = state.works.find((w) => w.id === activeDetailWorkId);
      const files = [...(e.target.files || [])].filter((f) => f.type.startsWith('image/'));
      if (!work || files.length === 0) return;

      work.images = work.images || [];
      const startIndex = work.images.length;
      showToast('กำลังอัปโหลดรูปภาพ...');
      for (const file of files) {
        try {
          const dataUrl = await compressImageFile(file);
          work.images.push(await uploadImageToCloud(dataUrl));
        } catch (err) {
          showToast(err.message);
        }
      }
      await saveState();
      activeGalleryIndex = startIndex;
      renderDetailGallery();
      renderWorks();
      showToast(`เพิ่มรูปภาพเข้าไปในผลงานแล้ว ${files.length} รูป`);
      e.target.value = '';
    });

    document.getElementById('editWorkFromDetailBtn').addEventListener('click', () => {
      const work = state.works.find((w) => w.id === activeDetailWorkId);
      if (!work) return;
      document.getElementById('workDetailDialog').close();
      openWorkDialog(work);
    });

    document.getElementById('deleteWorkBtn').addEventListener('click', async () => {
      const work = state.works.find((w) => w.id === activeDetailWorkId);
      if (!work) return;
      if (!confirm(`ต้องการลบผลงาน "${work.title}" หรือไม่?`)) return;

      (work.images || []).forEach(deleteCloudImage);
      state.works = state.works.filter((w) => w.id !== activeDetailWorkId);
      await saveState();
      document.getElementById('workDetailDialog').close();
      renderWorks();
      showToast('ลบผลงานเรียบร้อย');
    });

    // Copy buttons for contact info
    document.querySelectorAll('[data-copy-target]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const key = btn.dataset.copyTarget;
        const val = state.profile[key] || '';
        if (!val) {
          showToast('ยังไม่มีข้อมูลให้คัดลอก');
          return;
        }
        try {
          await navigator.clipboard.writeText(val);
          const labelMap = { phone: 'เบอร์โทร', email: 'อีเมล', address: 'ที่อยู่' };
          showToast(`คัดลอก${labelMap[key] || 'ข้อมูล'}แล้ว`);
        } catch {
          showToast('ไม่สามารถคัดลอกอัตโนมัติได้');
        }
      });
    });

    // Export / Import JSON backup
    document.getElementById('exportDataBtn').addEventListener('click', () => {
      const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `portfolio-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      showToast('ดาวน์โหลดไฟล์สำรองข้อมูลแล้ว');
    });

    document.getElementById('importDataInput').addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        const parsed = JSON.parse(text);
        if (!parsed.profile || !Array.isArray(parsed.works)) {
          throw new Error('รูปแบบไฟล์สำรองไม่ถูกต้อง');
        }
        state = {
          profile: { ...DEFAULT_PROFILE, ...parsed.profile },
          works: parsed.works,
        };
        await saveState();
        renderProfile();
        renderWorks();
        showToast('นำเข้าข้อมูลเรียบร้อย');
      } catch (err) {
        showToast(err.message || 'นำเข้าไฟล์ไม่สำเร็จ');
      }
      e.target.value = '';
    });
    // Cross-tab & revisit real-time sync
    if (syncChannel) {
      syncChannel.addEventListener('message', (event) => {
        if (event.data?.type === 'updated') refreshFromStorage();
      });
    }
    window.addEventListener('storage', (event) => {
      if (event.key === 'portfolio-sync-ping' || event.key === FALLBACK_KEY) {
        refreshFromStorage();
      }
    });
    window.addEventListener('pagehide', flushPendingSave);
    window.addEventListener('beforeunload', flushPendingSave);
    window.addEventListener('pageshow', () => refreshFromStorage());
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) flushPendingSave();
      else refreshFromStorage();
    });
  }

  // ---------- Init ----------
  async function init() {
    initTheme();
    initDialogs();
    initValidationAria();
    if (navigator.storage?.persist) {
      navigator.storage.persist().catch(() => {});
    }
    await loadState();
    renderProfile();
    renderWorks();
    bindEvents();
  }

  init();
})();
