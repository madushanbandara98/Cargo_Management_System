const app = document.querySelector('#app');
let activeShipment = null;
let activeConsignment = null;
let editingItemId = null;
let draftItems = [];
let editingDraftItemIndex = null;
let currentUser = null;
let trackingRecords = [];
let trackingStatusRefreshTimer = null;
let deliveryStatusRefreshTimer = null;

async function connectPrintAgent() {
  const qz = window.qz;
  if (!qz?.websocket) throw new Error('QZ Tray is not installed or available.');
  if (!qz.websocket.isActive()) await qz.websocket.connect();
  return qz;
}

async function getLocalPrinters() {
  const qz = await connectPrintAgent();
  const printers = await qz.printers.find();
  return { qz, printers: Array.isArray(printers) ? printers : [printers].filter(Boolean) };
}

function qrLabelHtml(labels, width, height) {
  return `<!doctype html><html><head><meta charset="utf-8"><style>@page{size:${width}mm ${height}mm;margin:0}*{box-sizing:border-box}html,body{margin:0;padding:0;background:#fff;font-family:Arial,sans-serif}.qr-box-label{width:${width}mm;height:${height}mm;display:flex;align-items:center;flex-direction:column;padding:12mm 8mm 8mm;text-align:center;page-break-after:always}.qr-box-label img{width:58mm;height:58mm;object-fit:contain}.qr-box-label strong{margin-top:7mm;font-size:19pt}.qr-box-label span{margin-top:3mm;font-size:11pt}.qr-box-label b{margin-top:6mm;font-size:16pt;letter-spacing:.08em}</style></head><body>${labels}</body></html>`;
}

async function printQrLabelsWithAgent(printer, labels, width, height) {
  const qz = await connectPrintAgent();
  const config = qz.configs.create(printer, { size: { width, height, units: 'mm' }, margins: 0, scaleContent: false });
  await qz.print(config, [{ type: 'pixel', format: 'html', flavor: 'plain', data: qrLabelHtml(labels, width, height) }]);
}

const carrierTrackingUrls = {
  Maersk: 'https://www.maersk.com/tracking/',
  MSC: 'https://www.msc.com/track-a-shipment',
  'Hapag-Lloyd': 'https://www.hapag-lloyd.com/en/online-business/track/track-by-container-solution.html',
  'CMA CGM': 'https://www.cma-cgm.com/ebusiness/tracking',
  ONE: 'https://ecomm.one-line.com/one-ecom/manage-shipment/cargo-tracking',
  Evergreen: 'https://ct.shipmentlink.com/servlet/TDB1_CargoTracking.do',
  COSCO: 'https://elines.coscoshipping.com/ebusiness/cargotracking',
  OOCL: 'https://www.oocl.com/eng/ourservices/eservices/cargotracking/Pages/cargotracking.aspx'
};

async function api(path, options = {}) {
  const response = await fetch(path, { headers: { 'Content-Type': 'application/json', ...(options.headers || {}) }, ...options });
  if (response.status === 204) return null;
  const contentType = response.headers.get('content-type') || '';
  const body = contentType.includes('application/json')
    ? await response.json().catch(() => ({ error: `The server returned an invalid response (${response.status}).` }))
    : { error: (await response.text()).trim() || `The server returned an empty response (${response.status}).` };
  if (!response.ok) throw new Error(body.error || 'Request failed.');
  return body;
}
function message(node, text, kind = 'error') { node.querySelector('.message')?.remove(); node.insertAdjacentHTML('afterbegin', `<p class="message ${kind}">${text}</p>`); }

function showToast(text, kind = 'success') {
  document.querySelector('.app-toast')?.remove();
  const toast = document.createElement('div');
  toast.className = `app-toast ${kind}`;
  toast.setAttribute('role', 'status');
  toast.setAttribute('aria-live', 'polite');
  toast.innerHTML = '<span class="app-toast-icon" aria-hidden="true">✓</span><span class="app-toast-message"></span><button type="button" aria-label="Dismiss notification">×</button>';
  toast.querySelector('.app-toast-message').textContent = text;
  document.body.append(toast);
  requestAnimationFrame(() => toast.classList.add('visible'));
  const dismiss = () => {
    if (!toast.isConnected) return;
    toast.classList.remove('visible');
    toast.addEventListener('transitionend', () => toast.remove(), { once: true });
    window.setTimeout(() => toast.remove(), 250);
  };
  toast.querySelector('button').onclick = dismiss;
  window.setTimeout(dismiss, 4500);
}

function identityInitials(value) {
  return String(value || '').trim().split(/\s+/).filter(Boolean).slice(0, 2).map(part => part[0]).join('').toUpperCase() || 'CM';
}

function hasAdministratorAccess(user = currentUser) {
  return ['OWNER', 'ADMIN'].includes(user?.role);
}

function updateSidebarIdentity(user) {
  const businessName = user.business_name || 'Cargo Management';
  const brandMark = document.querySelector('.dashboard-brand-mark');
  brandMark.replaceChildren();
  brandMark.classList.toggle('has-logo', Boolean(user.business_logo));
  if (user.business_logo) {
    const logo = document.createElement('img');
    logo.src = user.business_logo;
    logo.alt = '';
    brandMark.append(logo);
  } else brandMark.textContent = identityInitials(businessName);
  document.querySelector('#dashboard-business-name').textContent = businessName;
  const displayName = user.full_name || user.username;
  const adminName = document.querySelector('#admin-name');
  adminName.textContent = displayName;
  adminName.parentElement.prepend(adminName);
  document.querySelector('.profile-label').textContent = user.role === 'OWNER' ? 'System Owner' : user.role === 'ADMIN' ? 'Administrator' : 'Team member';
  document.querySelector('.avatar').textContent = identityInitials(displayName);
}

async function login() {
  window.clearInterval(trackingStatusRefreshTimer);
  app.replaceChildren();
  window.renderLogin({
    authenticate: credentials => api('/api/auth/login', { method: 'POST', body: JSON.stringify(credentials) }),
    loadBusiness: async () => (await api('/api/public/business')).businessName,
    onAuthenticated: dashboard
  });
}

async function dashboard() {
  let me;
  try { me = await api('/api/auth/me'); } catch { return login(); }
  window.clearReactView();
  currentUser = me.user;
  app.innerHTML = document.querySelector('#dashboard-template').innerHTML;
  document.querySelector('#shipment-workspace').insertAdjacentHTML('beforebegin', '<section id="overview-panel" class="hidden"></section>');
  initializeBusinessSettingsPanel();
  const sidebarTop = document.querySelector('.sidebar-top');
  sidebarTop.insertAdjacentHTML('afterbegin', '<div class="dashboard-brand"><span class="dashboard-brand-mark" aria-hidden="true">CM</span><div><strong id="dashboard-business-name">Cargo Management</strong><small>Cargo management</small></div></div>');
  let business = me.user.business_name || 'Cargo Management';
  try {
    business = me.user.business_name || (await api('/api/public/business')).businessName;
    document.title = `${business} · Dashboard`;
  } catch {}
  updateSidebarIdentity({ ...me.user, business_name: business });
  document.querySelector('#logout').onclick = async () => { await api('/api/auth/logout', { method: 'POST' }); login(); };
  document.querySelector('#new-shipment').onclick = () => { setActiveNavigation('new-shipment'); showNewShipmentForm(); };
  document.querySelector('#current-shipment').onclick = () => { setActiveNavigation('current-shipment'); showCurrentShipments(); };
  document.querySelector('#settings').onclick = () => { setActiveNavigation('settings'); showProfileSettings(currentUser); };
  document.querySelector('#profile-settings-form').addEventListener('submit', saveProfileSettings);
  document.querySelector('#change-password-form').addEventListener('submit', changeAdministratorPassword);
  configureBusinessLogoUpload();
  document.querySelector('#cancel-business-settings').onclick = () => {
    fillProfileSettings(currentUser);
    showToast('Unsaved settings were reset.', 'success');
  };
  if (hasAdministratorAccess(me.user)) {
    const overviewButton = document.createElement('button');
    overviewButton.id = 'overview';
    overviewButton.className = 'nav-button';
    overviewButton.textContent = 'Overview';
    overviewButton.onclick = () => { setActiveNavigation('overview'); showOverview(); };
    const customerButton = document.createElement('button');
    customerButton.id = 'customers';
    customerButton.className = 'nav-button';
    customerButton.textContent = 'Customers';
    document.querySelector('#current-shipment').after(customerButton);
    document.querySelector('#employees-panel').insertAdjacentHTML('beforebegin', '<section id="customers-panel" class="hidden"></section>');
    customerButton.onclick = () => { setActiveNavigation('customers'); showCustomerDirectory(); };
    const employeeButton = document.querySelector('#employees'); employeeButton.classList.remove('hidden'); employeeButton.onclick = () => { setActiveNavigation('employees'); showEmployeeManagement(); };
    const trackingButton = document.querySelector('#shipment-tracking'); trackingButton.classList.remove('hidden'); trackingButton.onclick = () => { setActiveNavigation('shipment-tracking'); showShipmentTracking(); };
    trackingButton.insertAdjacentHTML('afterend', '<button id="delivery-status" class="nav-button">Delivery status</button>');
    document.querySelector('#employees-panel').insertAdjacentHTML('beforebegin', '<section id="delivery-status-panel" class="hidden"><div class="page-heading"><h2>Delivery status</h2><p>Monitor customer deliveries updated by employees.</p></div><section class="card delivery-status-selector"><label>Shipment<select id="delivery-status-shipment"><option value="">Select shipment</option></select></label><span id="delivery-status-activation" class="delivery-status-activation hidden">Active</span></section><div id="delivery-status-content"><section class="card delivery-status-empty"><h3>Select a shipment</h3><p>Choose a shipment above to view its customer delivery progress.</p></section></div></section>');
    document.querySelector('#delivery-status').onclick = () => { setActiveNavigation('delivery-status'); showDeliveryStatus(); };
    const sidebarNavigation = document.querySelector('.sidebar-nav');
    document.querySelector('#current-shipment').textContent = 'Shipments';
    const navigationSection = label => { const heading = document.createElement('span'); heading.className = 'sidebar-section-label'; heading.textContent = label; return heading; };
    sidebarNavigation.replaceChildren(
      navigationSection('Operations'),
      overviewButton,
      document.querySelector('#current-shipment'),
      document.querySelector('#new-shipment'),
      document.querySelector('#delivery-status'),
      document.querySelector('#shipment-tracking'),
      navigationSection('Customers'),
      document.querySelector('#customers'),
      navigationSection('Administration'),
      document.querySelector('#employees'),
      document.querySelector('#settings')
    );
    if (me.user.role === 'OWNER') {
      const administratorsButton = document.createElement('button');
      administratorsButton.id = 'administrators';
      administratorsButton.className = 'nav-button';
      administratorsButton.textContent = 'Administrators';
      document.querySelector('#employees').before(administratorsButton);
      document.querySelector('#employees-panel').insertAdjacentHTML('beforebegin', '<section id="administrators-panel" class="hidden"></section>');
      administratorsButton.onclick = () => { setActiveNavigation('administrators'); showAdministratorManagement(); };
      const systemHealthButton = document.createElement('button');
      systemHealthButton.id = 'system-health';
      systemHealthButton.className = 'nav-button';
      systemHealthButton.textContent = 'System Health';
      administratorsButton.after(systemHealthButton);
      document.querySelector('#administrators-panel').insertAdjacentHTML('beforebegin', '<section id="system-health-panel" class="hidden"></section>');
      systemHealthButton.onclick = () => { setActiveNavigation('system-health'); showSystemHealth(); };
    }
    if (!document.querySelector('#sidebar-section-styles')) document.head.insertAdjacentHTML('beforeend', '<style id="sidebar-section-styles">.sidebar-nav::before{display:none}.sidebar-section-label{display:block;margin:.9rem 0 .2rem;padding:.9rem .8rem 0;border-top:1px solid #30394a;color:#8f99aa;font-size:.66rem;font-weight:800;letter-spacing:.1em;text-transform:uppercase}.sidebar-section-label:first-child{margin-top:0;padding-top:0;border-top:0}#overview::before{content:"◈"}#customers::before{content:"▤"}#administrators::before{content:"♛"}#system-health::before{content:"◒"}@media(max-width:700px){.sidebar-section-label{display:none}}</style>');
  } else {
    document.querySelector('#new-shipment').classList.add('hidden');
    document.querySelector('#settings').classList.add('hidden');
  }
  window.renderCreateShipmentForm(document.querySelector('#shipment-form'), {
    createShipment: details => api('/api/shipments', { method: 'POST', body: JSON.stringify(details) }),
    onCancel: showCurrentShipments,
    onCreated: async shipment => {
      document.querySelector('#shipment-form').classList.add('hidden');
      await loadShipments();
      openShipment(shipment);
    }
  });
  await loadShipments();
  if (hasAdministratorAccess(me.user)) { setActiveNavigation('overview'); showOverview(); }
  else { setActiveNavigation('current-shipment'); showCurrentShipments(); }
}

function setActiveNavigation(id) {
  if (id !== 'overview') document.querySelector('#overview-panel')?.classList.add('hidden');
  if (id !== 'system-health') document.querySelector('#system-health-panel')?.classList.add('hidden');
  document.querySelectorAll('.sidebar-nav .nav-button').forEach(button => {
    const active = button.id === id;
    button.classList.toggle('active', active);
    if (active) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
}

async function loadShipments() {
  const shipments = await api('/api/shipments'); const list = document.querySelector('#shipment-list');
  window.renderShipmentList(list, {
    shipments,
    administratorAccess: hasAdministratorAccess(),
    onOpen: openShipment,
    onEdit: showEditShipmentDialog,
    onDelete: showDeleteShipmentDialog,
    onStatusChange: async (shipment, nextStatus) => {
      const activating = nextStatus === 'ACTIVE';
      await api(`/api/shipments/${shipment.id}/status`, { method: 'PATCH', body: JSON.stringify({ status: nextStatus }) });
      showToast(`Shipment ${activating ? 'activated' : 'deactivated'}.`);
      await loadShipments();
    }
  });
}

function showEditShipmentDialog(shipment) {
  const dialog = document.createElement('dialog');
  dialog.className = 'confirm-dialog shipment-edit-dialog';
  dialog.innerHTML = `<form><h2>Edit shipment details</h2><p>Add the container number when it becomes available.</p><label>Container number / reference<input name="containerNumber" value="${escapeHtml(shipment.container_number)}" placeholder="Enter in any format"><small>Optional until the container is assigned. Any format is accepted.</small></label><label>Shipment name<input name="name" value="${escapeHtml(shipment.name)}" required></label><label>Internal reference<input name="reference" value="${escapeHtml(shipment.reference)}" required></label><div class="confirm-dialog-actions"><button type="button" class="secondary" data-cancel>Cancel</button><button>Save changes</button></div></form>`;
  document.body.append(dialog);
  const form = dialog.querySelector('form');
  dialog.querySelector('[data-cancel]').onclick = () => dialog.close();
  dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); });
  dialog.addEventListener('close', () => dialog.remove());
  form.onsubmit = async event => {
    event.preventDefault();
    const submit = form.querySelector('button:not([type="button"])');
    submit.disabled = true;
    submit.textContent = 'Saving…';
    try {
      await api(`/api/shipments/${shipment.id}`, { method: 'PATCH', body: JSON.stringify(Object.fromEntries(new FormData(form))) });
      dialog.close();
      showToast('Shipment details updated.');
      await loadShipments();
    } catch (error) {
      submit.disabled = false;
      submit.textContent = 'Save changes';
      message(form, error.message);
    }
  };
  dialog.showModal();
}

function showDeleteShipmentDialog(shipment) {
  const dialog = document.createElement('dialog');
  dialog.className = 'confirm-dialog';
  dialog.innerHTML = `<form id="delete-shipment-form"><div class="confirm-dialog-icon" aria-hidden="true">!</div><h2>Delete shipment and its records?</h2><p>Permanently delete <strong>${escapeHtml(shipment.name)}</strong>, including its customer deliveries, box items, invoices, and document records. Saved customer profiles will remain available.</p><label>Enter your administrator password<input name="password" type="password" autocomplete="current-password" required autofocus></label><div class="confirm-dialog-actions"><button type="button" class="secondary" data-cancel>Cancel</button><button class="danger-button">Delete everything</button></div></form>`;
  document.body.append(dialog);
  const form = dialog.querySelector('#delete-shipment-form');
  dialog.querySelector('[data-cancel]').onclick = () => dialog.close();
  dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); });
  dialog.addEventListener('close', () => dialog.remove());
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const submit = form.querySelector('.danger-button');
    submit.disabled = true;
    submit.textContent = 'Deleting…';
    try {
      await api(`/api/shipments/${shipment.id}`, { method: 'DELETE', body: JSON.stringify(Object.fromEntries(new FormData(form))) });
      dialog.close();
      await loadShipments();
    } catch (error) {
      submit.disabled = false;
      submit.textContent = 'Delete everything';
      message(form, error.message);
    }
  });
  dialog.showModal();
}

function clarifyPricingLabels(panel) {
  const apply = () => {
    const defaultRate = panel.querySelector('[name="ratePerCubic"]')?.closest('label');
    if (defaultRate && !defaultRate.closest('#item-editor')) defaultRate.firstChild.textContent = 'Default rate per m³ (€)';
    panel.querySelectorAll('#draft-item-form [name="ratePerCubic"], #item-form [name="ratePerCubic"]').forEach(input => {
      const label = input.closest('label');
      if (label) label.firstChild.textContent = 'Special rate per m³ (optional)';
    });
  };
  apply();
  new MutationObserver(apply).observe(panel, { childList: true, subtree: true });
}

function installShipmentPageEnhancements(panel) {
  if (!document.querySelector('#shipment-page-enhancement-styles')) {
    document.head.insertAdjacentHTML('beforeend', `<style id="shipment-page-enhancement-styles">
      .shipment-page{overflow:visible!important;background:#eef2f6!important;border:0!important;box-shadow:none!important}
      .shipment-screen-header.shipment-hero-header{position:relative;overflow:hidden;max-width:1400px;margin:0 auto 1rem;padding:1.6rem 2rem;border-radius:20px;background:linear-gradient(125deg,#102b46,#173c60);color:#fff;box-shadow:0 14px 34px #102b4626}
      .shipment-screen-header.shipment-hero-header:before{content:"";position:absolute;inset:0 auto 0 0;width:6px;background:#f0d405;pointer-events:none}
      .shipment-screen-header.shipment-hero-header:after{display:none!important}
      .shipment-hero-header>div:first-child{position:relative;z-index:1}.shipment-hero-header>div:first-child:before{content:"SHIPMENT WORKSPACE";display:block;margin-bottom:.45rem;color:#ffef7c;font-size:.7rem;font-weight:900;letter-spacing:.14em}
      .shipment-hero-header h1{color:#fff!important;font-size:clamp(1.45rem,3vw,2.2rem)!important;letter-spacing:-.03em!important}.shipment-hero-header p{color:#c9d8e8!important}
      .shipment-hero-header .shipment-header-actions{position:relative;z-index:2;gap:.7rem}.shipment-hero-header #back-to-dashboard{display:inline-flex;align-items:center;justify-content:center;min-width:174px;height:50px!important;padding:.65rem 1rem!important;border:1px solid #ffb5a5!important;border-radius:12px!important;background:#ffd9d0!important;color:#853528!important;box-shadow:0 8px 18px #00000018!important;font-weight:850}.shipment-hero-header #back-to-dashboard:hover{border-color:#ff907c!important;background:#ffc5b9!important;color:#6f281d!important;transform:translateY(-1px)}
      .shipment-hero-header #customer-switcher{display:flex;align-items:center;gap:.7rem;min-width:240px;height:50px!important;padding:.45rem .8rem!important;border:1px solid #75d9ca!important;border-radius:12px!important;background:#b9eee5!important;color:#075e5a!important;box-shadow:0 8px 18px #00000018!important}.shipment-hero-header #customer-switcher:hover{border-color:#4fc5b5!important;background:#9fe5da!important;transform:translateY(-1px)}.shipment-hero-header #customer-switcher .customer-switcher-meta{display:none!important}.shipment-hero-header #customer-switcher .customer-switcher-copy strong{font-size:.68rem;letter-spacing:.08em;text-transform:uppercase}.shipment-hero-header #customer-switcher .customer-switcher-label{color:#075e5a!important;font-size:.82rem;font-weight:850}.shipment-hero-header #customer-switcher .customer-switcher-chevron{margin-left:auto;color:#075e5a}
      .shipment-page .delivery-items{border:1px solid #dfe5ec;border-radius:16px;background:#fff;box-shadow:0 6px 20px #20344d0b}
      .shipment-page .delivery-items>h3{margin:0;color:#1d2a3a;font-size:1.25rem}
      .item-section-heading{display:flex;align-items:center;justify-content:space-between;gap:1rem;margin-bottom:1rem}.item-section-heading-copy p{margin:.35rem 0 0;color:#69778a;font-size:.86rem}.item-section-heading-copy h3{margin:0}
      .dimension-calculator-trigger{display:inline-flex;align-items:center;gap:.55rem;padding:.65rem .85rem;border:1px solid #d7c22b;border-radius:10px;background:#fff2a6;color:#3e3700;font-weight:900;white-space:nowrap}.dimension-calculator-trigger:hover{background:#ffea65}.dimension-calculator-trigger span{display:grid;place-items:center;width:1.45rem;height:1.45rem;border-radius:6px;background:#fff9cf;font-size:1rem}
      .dimension-calculator-dialog{width:min(560px,calc(100% - 2rem));padding:0;border:0;border-radius:20px;background:transparent;box-shadow:0 25px 80px #00152e55}.dimension-calculator-dialog::backdrop{background:#0c203a88}.dimension-calculator{overflow:hidden;border-radius:20px;background:#fff}.dimension-calculator-top{padding:1.35rem 1.5rem 1.1rem;background:linear-gradient(135deg,#102b46,#173c60);color:#fff}.dimension-calculator-top-row{display:flex;align-items:flex-start;justify-content:space-between;gap:1rem}.dimension-calculator-top h2{margin:0;font-size:1.3rem}.dimension-calculator-top p{margin:.35rem 0 0;color:#c9d8e8;font-size:.82rem}.dimension-calculator-close{width:2rem;height:2rem;border-radius:8px;background:#ffffff18;color:#fff;font-size:1.3rem}.dimension-calculator-display{margin-top:1rem;padding:.85rem 1rem;border:1px solid #ffffff22;border-radius:12px;background:#081c30;color:#fff;text-align:right}.dimension-calculator-display small{display:block;color:#9eb5ca;font-size:.7rem;text-transform:uppercase;letter-spacing:.08em}.dimension-calculator-display strong{display:block;margin-top:.2rem;color:#ffef7c;font-size:1.7rem;letter-spacing:.03em}.dimension-calculator-body{padding:1.35rem 1.5rem}.dimension-calculator-grid{display:grid;grid-template-columns:1fr 1fr;gap:.9rem}.dimension-calculator-grid .full{grid-column:1/-1}.dimension-calculator-field{display:grid;gap:.35rem;color:#69778a;font-size:.75rem;font-weight:850}.dimension-calculator-field input,.dimension-calculator-field select{width:100%;padding:.7rem .75rem;border:1px solid #cfd8e3;border-radius:9px;background:#fbfcfd;color:#1d2a3a;outline:0}.dimension-calculator-field input:focus,.dimension-calculator-field select:focus{border-color:#718eaa;box-shadow:0 0 0 3px #718eaa22}.dimension-calculator-result{margin-top:1rem;padding:.75rem .85rem;border-radius:10px;background:#f4faf7;color:#16764b;font-size:.82rem;font-weight:800}.dimension-calculator-actions{display:flex;justify-content:flex-end;gap:.65rem;margin-top:1.2rem}.dimension-calculator-actions button{padding:.7rem 1rem;border-radius:9px;font-weight:850}.dimension-calculator-cancel{border:1px solid #dfe5ec;background:#fff;color:#102b46}.dimension-calculator-submit{background:#16764b;color:#fff}.dimension-calculator-calculate{background:#fff2a6;color:#3e3700}
      @media(max-width:600px){.shipment-screen-header.shipment-hero-header{padding:1.25rem}.shipment-hero-header .shipment-header-actions{width:100%}.item-section-heading{align-items:stretch;flex-direction:column}.dimension-calculator-trigger{justify-content:center}.dimension-calculator-grid{grid-template-columns:1fr}.dimension-calculator-grid .full{grid-column:auto}.dimension-calculator-body{padding:1.1rem}.dimension-calculator-actions{display:grid;grid-template-columns:1fr}.dimension-calculator-actions button{width:100%}}
    </style>`);
  }
  const header = document.querySelector('.shipment-screen-header');
  header?.classList.add('shipment-hero-header');
  const selectorHeading = document.querySelector('#customer-switcher .customer-switcher-copy strong');
  if (selectorHeading) selectorHeading.textContent = 'Select customer';
  const selectorLabel = document.querySelector('#customer-switcher .customer-switcher-label');
  if (selectorLabel) { selectorLabel.textContent = ''; selectorLabel.style.display = 'none'; }
  const enhance = () => {
    const editor = panel.querySelector('#item-editor');
    const section = editor?.querySelector('.delivery-items');
    if (!section || section.querySelector('.dimension-calculator-trigger')) return;
    const heading = document.createElement('div');
    heading.className = 'item-section-heading';
    const title = section.querySelector('h3');
    heading.innerHTML = `<div class="item-section-heading-copy"><h3>${title?.innerHTML || 'Delivery items'}</h3><p>Add boxes and dimensions for this customer.</p></div><button type="button" class="dimension-calculator-trigger"><span>🧮</span> Calculator</button>`;
    title?.replaceWith(heading);
    heading.querySelector('.dimension-calculator-trigger').onclick = () => openShipmentDimensionCalculator(panel);
  };
  enhance();
  if (!panel.dataset.shipmentEnhancementsInstalled) {
    panel.dataset.shipmentEnhancementsInstalled = 'true';
    new MutationObserver(enhance).observe(panel.querySelector('#item-editor') || panel, { childList: true, subtree: true });
  }
}

function applyShipmentHeaderActionStyles(panel) {
  if (panel.querySelector('#shipment-header-action-overrides')) return;
  panel.insertAdjacentHTML('beforeend', `<style id="shipment-header-action-overrides">
    .shipment-hero-header #back-to-dashboard{border:1px solid #293241!important;border-radius:12px!important;background:#111827!important;color:#fff!important;box-shadow:0 8px 18px #00000028!important}
    .shipment-hero-header #back-to-dashboard:hover{border-color:#4b5563!important;background:#1f2937!important;color:#fff!important}
    .shipment-hero-header #customer-switcher{border:1px solid #d6b51c!important;border-radius:12px!important;background:#f2d24b!important;color:#1d2433!important;box-shadow:0 8px 18px #00000028!important}
    .shipment-hero-header #customer-switcher:hover{border-color:#e8c42b!important;background:#ffdf62!important;color:#1d2433!important}
    .shipment-hero-header #customer-switcher .customer-switcher-meta{display:none!important}
    .shipment-hero-header #customer-switcher .customer-switcher-label{color:#1d2433!important}
    .shipment-hero-header #customer-switcher .customer-switcher-icon{background:#fff8cf!important;color:#1d2433!important}
    .shipment-hero-header #customer-switcher .customer-switcher-chevron{color:#1d2433!important}
    .shipment-page .customer-heading::before{display:none!important}
    .shipment-page .page-action-bar{display:flex!important;align-items:stretch!important;flex-direction:column!important;gap:.8rem!important}
    .shipment-page .shipment-action-dropdown{width:min(100%,1180px);margin:0 auto;border:1px solid #dfe5ec;border-radius:14px;background:#fff;overflow:hidden;box-shadow:0 4px 16px #20344d0b}
    .shipment-page .shipment-action-dropdown>summary{display:flex;align-items:center;justify-content:space-between;padding:1rem 1.2rem;cursor:pointer;list-style:none;color:#263247;font-weight:900;letter-spacing:.04em;text-transform:uppercase}
    .shipment-page .shipment-action-dropdown>summary::-webkit-details-marker{display:none}.shipment-page .shipment-action-dropdown>summary::after{content:"⌄";font-size:1.35rem;color:#6b7485;transition:transform .15s ease}.shipment-page .shipment-action-dropdown[open]>summary{border-bottom:1px solid #e3e8ee;background:#fbfcfd}.shipment-page .shipment-action-dropdown[open]>summary::after{transform:rotate(180deg)}
    .shipment-page .shipment-action-dropdown>.payment-information,.shipment-page .shipment-action-dropdown>.invoice-actions{width:100%!important;margin:0!important;border:0!important;border-radius:0!important;box-shadow:none!important}
    .shipment-page .page-action-bar>.customer-actions{width:min(100%,1180px)!important;margin:0 auto!important;justify-content:center!important}
  </style>`);
}

function openShipmentDimensionCalculator(panel) {
  let dialog = document.querySelector('#dimension-calculator-dialog');
  if (dialog) dialog.remove();
  const itemForm = panel.querySelector('#item-form, #draft-item-form');
  const defaultRate = Number(panel.querySelector('[name="ratePerCubic"]')?.value || 530);
  const currentRate = Number(itemForm?.elements.ratePerCubic?.value || defaultRate);
  dialog = document.createElement('dialog');
  dialog.id = 'dimension-calculator-dialog';
  dialog.className = 'dimension-calculator-dialog';
  dialog.innerHTML = `<form method="dialog" class="dimension-calculator"><div class="dimension-calculator-top"><div class="dimension-calculator-top-row"><div><h2>Dimension calculator</h2><p>Calculate box dimensions from price and volume rate.</p></div><button type="button" class="dimension-calculator-close" aria-label="Close">×</button></div><div class="dimension-calculator-display"><small>Calculated volume</small><strong data-calculator-display>0.000 m³</strong></div></div><div class="dimension-calculator-body"><div class="dimension-calculator-grid"><label class="dimension-calculator-field">Total item price (€)<input name="price" type="number" min="0" step="0.01" placeholder="e.g. 36.00" required></label><label class="dimension-calculator-field">Price per m³ (€)<input name="rate" type="number" min="0" step="0.01" value="${currentRate.toFixed(2)}" required></label><label class="dimension-calculator-field full">Shape<select name="shape"><option value="rectangular">Rectangular box</option><option value="cube">Cube</option></select></label><label class="dimension-calculator-field">Height (cm)<input name="height" type="number" min="0.01" step="0.01" placeholder="Enter height"></label><label class="dimension-calculator-field">Width (cm)<input name="width" type="number" min="0.01" step="0.01" placeholder="Enter width"></label><label class="dimension-calculator-field full">Depth (cm)<input name="depth" type="number" min="0.01" step="0.01" placeholder="Calculated depth"></label></div><div class="dimension-calculator-result" data-calculator-result>Enter price and rate, then calculate.</div><div class="dimension-calculator-actions"><button type="button" class="dimension-calculator-cancel">Cancel</button><button type="button" class="dimension-calculator-calculate">Calculate</button><button type="submit" class="dimension-calculator-submit">Send to item form</button></div></div></form>`;
  document.body.append(dialog);
  const form = dialog.querySelector('form');
  const display = dialog.querySelector('[data-calculator-display]');
  const result = dialog.querySelector('[data-calculator-result]');
  const calculate = () => {
    const price = Number(form.elements.price.value);
    const rate = Number(form.elements.rate.value);
    const shape = form.elements.shape.value;
    if (!Number.isFinite(price) || price < 0 || !Number.isFinite(rate) || rate <= 0) return result.textContent = 'Enter a valid total price and price per m³.';
    const volume = price / rate;
    if (shape === 'cube') {
      const side = Math.cbrt(volume * 1_000_000);
      form.elements.height.value = side.toFixed(2); form.elements.width.value = side.toFixed(2); form.elements.depth.value = side.toFixed(2);
    } else {
      const height = Number(form.elements.height.value); const width = Number(form.elements.width.value);
      if (!Number.isFinite(height) || height <= 0 || !Number.isFinite(width) || width <= 0) return result.textContent = 'Enter height and width for a rectangular box.';
      form.elements.depth.value = ((volume * 1_000_000) / (height * width)).toFixed(2);
    }
    display.textContent = `${volume.toFixed(3)} m³`;
    result.textContent = `Dimensions: ${form.elements.height.value} × ${form.elements.width.value} × ${form.elements.depth.value} cm`;
  };
  dialog.querySelector('.dimension-calculator-close').onclick = () => dialog.close();
  dialog.querySelector('.dimension-calculator-cancel').onclick = () => dialog.close();
  dialog.querySelector('.dimension-calculator-calculate').onclick = calculate;
  form.onsubmit = event => { event.preventDefault(); calculate(); if (!form.elements.height.value || !form.elements.width.value || !form.elements.depth.value) return; const target = panel.querySelector('#item-form, #draft-item-form'); if (!target) return dialog.close(); target.elements.height.value = form.elements.height.value; target.elements.width.value = form.elements.width.value; target.elements.depth.value = form.elements.depth.value; const targetRate = target.elements.ratePerCubic; if (targetRate) targetRate.value = Math.abs(Number(form.elements.rate.value) - defaultRate) < 0.001 ? '' : form.elements.rate.value; dialog.close(); };
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  dialog.showModal();
}

async function openShipment(shipment, pushHistory = true) {
  if (!hasAdministratorAccess()) return openEmployeeShipment(shipment, pushHistory);
  activeShipment = shipment;
  activeConsignment = null;
  draftItems = [];
  editingDraftItemIndex = null;
  if (pushHistory) history.pushState({ view: 'shipment', shipmentId: shipment.id }, '', `#shipment-${shipment.id}`);
  app.innerHTML = `<style>.shipment-screen{min-height:100vh;background:#f7f8fb;padding:1.5rem}.shipment-screen-header{max-width:1400px;margin:0 auto 1rem;display:flex;justify-content:space-between;align-items:center;gap:1rem}.shipment-screen-header h1{margin:0;font-size:1.5rem}.shipment-screen-header p{margin:.25rem 0 0;color:#687086}.shipment-header-actions{display:flex;align-items:center;gap:.65rem}.shipment-header-actions #customer-switcher{display:flex;align-items:center;gap:.6rem;min-width:230px;padding:.55rem .7rem;text-align:left}.customer-switcher-icon{display:grid;place-items:center;width:30px;height:30px;flex:0 0 30px;border-radius:8px;color:#176fc1;background:#eaf3fc;font-size:1rem}.customer-switcher-copy{min-width:0;flex:1}.customer-switcher-copy strong,.customer-switcher-copy small{display:block}.customer-switcher-copy strong{font-size:.78rem}.customer-switcher-copy small{max-width:155px;margin-top:.1rem;overflow:hidden;color:#687086;font-size:.68rem;font-weight:500;text-overflow:ellipsis;white-space:nowrap}.customer-switcher-chevron{color:#687086;font-size:1rem}.shipment-screen-main{max-width:1400px;margin:auto}@media(max-width:600px){.shipment-screen{padding:1rem}.shipment-screen-header{align-items:flex-start;flex-direction:column}.shipment-header-actions{width:100%;justify-content:space-between;flex-wrap:wrap}.shipment-header-actions #customer-switcher{min-width:0;flex:1}.shipment-header-actions #back-to-dashboard{flex:0 0 auto}}</style><main class="shipment-screen"><header class="shipment-screen-header"><div><h1>${escapeHtml(shipment.name)}</h1><p>${escapeHtml(shipment.reference)}</p></div><div class="shipment-header-actions"><button id="customer-switcher" type="button" class="secondary"><span class="customer-switcher-icon" aria-hidden="true">♟</span><span class="customer-switcher-copy"><strong>Customer</strong><small class="customer-switcher-label">Choose a customer</small><small class="customer-switcher-meta">Select from this shipment</small></span><span class="customer-switcher-chevron" aria-hidden="true">⌄</span></button><button id="back-to-dashboard" class="secondary">← Back to dashboard</button></div></header><section id="consignment-panel" class="card"></section></main>`;
  document.querySelector('#back-to-dashboard').onclick = () => {
    history.replaceState({ view: 'dashboard' }, '', '#dashboard');
    dashboard();
  };
  const panel = document.querySelector('#consignment-panel');
  const consignments = await api(`/api/shipments/${shipment.id}/consignments`);
  panel.className = 'card shipment-page';
  panel.innerHTML = `<style>.shipment-page{padding:0;overflow:hidden}.customer-form{padding:1.5rem;background:#fff500}.customer-heading{text-align:center}.customer-heading h2{margin:0}.customer-heading p{margin:.25rem 0 1.25rem}.customer-grid{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:.8rem 1rem}.customer-grid .wide{grid-column:span 4}.customer-grid label:nth-child(5),.customer-grid label:nth-child(7){grid-column:span 2}.items-entered{display:flex;margin-top:1rem;align-items:center}.items-entered input{width:auto}.customer-actions{display:flex;justify-content:flex-end;gap:.75rem;margin-top:1rem}.saved-customers{padding:1rem 1.5rem;border-bottom:1px solid #d9dde5}.saved-customers h3,.delivery-items h3{margin:.1rem 0 .8rem}.saved-customers button{margin:0 .5rem .5rem 0}.customer-entry{display:inline-flex;align-items:center;margin:0 .5rem .5rem 0}.customer-entry button{margin:0}.customer-entry .remove-customer{border-radius:0 8px 8px 0;padding:.55rem .7rem;background:#f9dedc;color:#8a1c14}.customer-entry button:first-child{border-radius:8px 0 0 8px}.delivery-items{padding:1.5rem;background:#f4f5f7}.item-form{display:grid;grid-template-columns:repeat(4,minmax(100px,1fr)) 2fr auto;align-items:end;gap:.75rem}.item-form .description-field{grid-column:auto}.items-table{background:#fff;margin:1.25rem 0}.items-table th{white-space:nowrap}.empty-table{text-align:center;padding:1.25rem!important;color:#687086}.shipment-totals{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:1rem}.shipment-totals div{padding:.85rem;background:#fff;border:1px solid #cbd1dc;text-align:center}.shipment-totals span,.shipment-totals strong{display:block}.shipment-totals span{font-size:.82rem}.shipment-totals strong{margin-top:.3rem;font-size:1.15rem}@media(max-width:900px){.customer-grid{grid-template-columns:repeat(2,minmax(0,1fr))}.customer-grid .wide,.customer-grid label:nth-child(5),.customer-grid label:nth-child(7){grid-column:span 1}.item-form{grid-template-columns:repeat(2,minmax(0,1fr))}.shipment-totals{grid-template-columns:repeat(2,minmax(0,1fr))}}@media(max-width:550px){.customer-grid,.item-form,.shipment-totals{grid-template-columns:1fr}.customer-actions{justify-content:stretch}.customer-actions button{flex:1}}</style><form id="consignment-form" class="customer-form"><div class="customer-heading"><h2>Customer delivery</h2><p>Add the customer and every item included in this shipment.</p></div><div class="customer-grid"><label>Customer reference<input name="customerRef" placeholder="e.g. M-100" required></label><label>Customer name<input name="customerName" placeholder="e.g. Madushan Perera" required></label><label>Customer ID<input name="customerId" placeholder="e.g. Passport or ID number"></label><label class="wide">Pickup address<input name="germanAddress" placeholder="Name, street and house number, postcode, city"></label><label>Phone (DE)<input name="phoneDE" placeholder="+49 ..."></label><label class="wide">Delivery address<input name="sriLankanAddress" placeholder="Name, street and house number, postcode, city"></label><label>Phone (LK)<input name="phoneLK" placeholder="+94 ..."></label><label>Special price per m³ (€)<input name="ratePerCubic" type="number" min="0" step="0.01" value="530"></label><label>Delivery charge (€)<input name="deliveryCharge" type="number" min="0" step="0.01" value="0"></label></div><div class="customer-footer"><div class="customer-actions"><button>Save customer</button><button type="button" id="new-customer" class="secondary">New customer</button></div></div></form><section class="saved-customers"><div class="customer-drawer-heading"><h3>Customers in this shipment</h3><button type="button" class="customer-drawer-close" aria-label="Close customer list">×</button></div><div id="consignments">${consignments.map(c => `<span class="customer-entry"><button class="secondary" data-consignment="${c.id}">${escapeHtml(c.customer_ref)} — ${escapeHtml(c.customer_name)}</button><button type="button" class="remove-customer" data-remove-consignment="${c.id}" data-customer-ref="${escapeHtml(c.customer_ref)}" aria-label="Remove ${escapeHtml(c.customer_ref)} from this shipment">Remove</button></span>`).join('') || '<p>No customers added yet.</p>'}</div></section><div id="item-editor"><p class="item-empty-state">Save or load a customer to add delivery items.</p></div><div class="shipment-completion"><label class="items-entered"><input name="allItemsEntered" form="consignment-form" type="checkbox"> All items are entered</label></div>`;
  panel.querySelector('#consignments').innerHTML = consignments.length ? `<details id="customer-list-panel" class="customer-list-panel" open><summary><span>Customer list <span class="customer-count">${consignments.length}</span></span><span class="list-chevron" aria-hidden="true">⌄</span></summary><div class="customer-list-content"><label class="customer-search">Search customers<input id="customer-search" type="search" placeholder="Reference or name"></label><div class="customer-list">${consignments.map(c => `<div class="customer-row" data-customer-search="${escapeHtml(`${c.customer_ref} ${c.customer_name}`.toLowerCase())}"><button type="button" class="customer-load" data-consignment="${c.id}"><span><strong>${escapeHtml(c.customer_ref)} — ${escapeHtml(c.customer_name)}</strong><small>Load customer delivery</small></span><span class="load-arrow" aria-hidden="true">›</span></button><details class="customer-menu"><summary aria-label="Actions for ${escapeHtml(c.customer_ref)}">⋮</summary><button type="button" data-remove-consignment="${c.id}" data-customer-ref="${escapeHtml(c.customer_ref)}">Remove from shipment</button></details></div>`).join('')}</div></div></details>` : '<p>No customers added yet.</p>';
  panel.querySelector('#customer-list-panel')?.removeAttribute('open');
  panel.querySelector('style').textContent += `.shipment-page{margin-top:1rem;border-radius:16px}.customer-form{display:block;padding:clamp(1rem,3vw,2rem)}.customer-heading{margin-bottom:1.5rem}.customer-heading p{margin-bottom:0}.customer-grid{gap:1rem 1.25rem}.customer-grid label:nth-child(-n+3){grid-column:span 2}.customer-grid label:nth-child(8),.customer-grid label:nth-child(9){grid-column:span 2}.items-entered{margin-top:1.25rem}.customer-actions{margin-top:1.5rem}.saved-customers{padding:1.25rem clamp(1rem,3vw,2rem)}.delivery-items{padding:clamp(1rem,3vw,2rem)}.item-form{margin-top:1rem}.shipment-totals{margin-top:1.25rem}.items-table{display:block;overflow-x:auto}.items-table th,.items-table td{white-space:nowrap}@media(max-width:900px){.customer-grid label:nth-child(-n+3),.customer-grid label:nth-child(8),.customer-grid label:nth-child(9),.customer-grid .wide,.customer-grid label:nth-child(5),.customer-grid label:nth-child(7){grid-column:span 1}}@media(max-width:600px){.shipment-page{margin-top:.5rem;border-radius:12px}.customer-grid,.item-form,.shipment-totals{grid-template-columns:1fr}.customer-actions{display:grid;grid-template-columns:1fr 1fr}.customer-actions button{width:100%}.items-table{font-size:.86rem}.items-table th,.items-table td{padding:.5rem}}`;
  panel.querySelector('style').textContent += `.customer-form,.customer-grid,.items-entered,.customer-actions{height:auto!important;min-height:0!important;align-content:start!important}.customer-grid{grid-auto-rows:auto!important;row-gap:1rem!important}.customer-grid label,.items-entered,.customer-actions{margin-bottom:0!important}.customer-actions{padding:0!important}.saved-customers{min-height:0!important}.saved-customers p{margin:.5rem 0 0}.delivery-items{margin-top:0!important}@media(min-width:901px){.customer-grid{column-gap:1.5rem!important}.customer-actions{margin-top:1.25rem!important}}`;
  const customerGrid = panel.querySelector('.customer-grid');
  customerGrid.querySelector('[name="customerId"]').closest('label').insertAdjacentHTML('afterend', '<label class="billing-email-field">Billing email<input name="billingEmail" type="email" placeholder="customer@example.com"><small>Invoice PDFs will be sent to this address.</small></label>');
  const pickupAddressLabel = customerGrid.querySelector('[name="germanAddress"]').closest('label');
  const deliveryAddressLabel = customerGrid.querySelector('[name="sriLankanAddress"]').closest('label');
  pickupAddressLabel.insertAdjacentHTML('beforebegin', '<label>Pickup contact name<input name="pickupContactName" placeholder="e.g. Madushan Perera"></label>');
  deliveryAddressLabel.insertAdjacentHTML('beforebegin', '<label>Delivery contact name<input name="deliveryContactName" placeholder="e.g. Nimal Perera"></label>');
  pickupAddressLabel.classList.remove('wide');
  deliveryAddressLabel.classList.remove('wide');
  pickupAddressLabel.querySelector('input').placeholder = 'Street and house number, postcode, city';
  deliveryAddressLabel.querySelector('input').placeholder = 'Street and house number, postcode, city';
  customerGrid.querySelector('[name="phoneDE"]').closest('label').firstChild.textContent = 'Pickup contact number';
  customerGrid.querySelector('[name="phoneLK"]').closest('label').firstChild.textContent = 'Delivery contact number';
  const fieldLabel = name => customerGrid.querySelector(`[name="${name}"]`).closest('label');
  const customerDetails = document.createElement('section');
  customerDetails.className = 'customer-form-section customer-details-section';
  customerDetails.innerHTML = '<div class="form-section-heading"><span class="form-section-icon" aria-hidden="true">👤</span><div><h3>Customer details</h3><p>Customer identity and invoice contact</p></div></div><div class="customer-identity-fields"></div>';
  const identityFields = customerDetails.querySelector('.customer-identity-fields');
  ['customerRef', 'customerName', 'customerId', 'billingEmail'].forEach(name => identityFields.append(fieldLabel(name)));

  const routeDetails = document.createElement('div');
  routeDetails.className = 'route-details-grid';
  const pickupSection = document.createElement('section');
  pickupSection.className = 'customer-form-section route-card pickup-card';
  pickupSection.innerHTML = '<div class="form-section-heading"><span class="form-section-icon" aria-hidden="true">↗</span><div><h3>Pickup details</h3><p>Germany</p></div></div><div class="route-fields"></div>';
  ['pickupContactName', 'germanAddress', 'phoneDE'].forEach(name => pickupSection.querySelector('.route-fields').append(fieldLabel(name)));
  const deliverySection = document.createElement('section');
  deliverySection.className = 'customer-form-section route-card route-delivery-card';
  deliverySection.innerHTML = '<div class="form-section-heading"><span class="form-section-icon" aria-hidden="true">⌂</span><div><h3>Delivery details</h3><p>Sri Lanka</p></div></div><div class="route-fields"></div>';
  ['deliveryContactName', 'sriLankanAddress', 'phoneLK'].forEach(name => deliverySection.querySelector('.route-fields').append(fieldLabel(name)));
  routeDetails.append(pickupSection, deliverySection);

  const pricingSection = document.createElement('section');
  pricingSection.className = 'customer-form-section pricing-section';
  pricingSection.innerHTML = '<div class="form-section-heading"><span class="form-section-icon" aria-hidden="true">€</span><div><h3>Pricing</h3><p>Shipment-specific charges</p></div></div><div class="pricing-fields"></div>';
  ['ratePerCubic', 'deliveryCharge'].forEach(name => pricingSection.querySelector('.pricing-fields').append(fieldLabel(name)));
  const noteSection = document.createElement('section');
  noteSection.className = 'customer-form-section note-section';
  noteSection.innerHTML = '<details class="special-note-details"><summary><span class="form-section-icon" aria-hidden="true">✎</span><span class="special-note-heading"><strong>Special note</strong><small>Click to add optional instructions for this customer</small></span><span class="special-note-chevron" aria-hidden="true">⌃</span></summary><div class="note-fields"></div></details>';
  const noteLabel = document.createElement('label');
  noteLabel.className = 'special-note-field';
  noteLabel.innerHTML = '<span>Note</span><textarea name="specialNote" form="consignment-form" rows="3" maxlength="1000" placeholder="Add a fragile-item, delivery, or handling note..."></textarea>';
  noteSection.querySelector('.note-fields').append(noteLabel);
  customerGrid.append(customerDetails, routeDetails, pricingSection);
  panel.querySelector('style').textContent += `.route-delivery-card{border-top:3px solid #64748b}`;
  panel.querySelector('style').textContent += `.customer-form-section input,.customer-form-section textarea{width:100%;min-width:0;box-sizing:border-box;font:inherit}.customer-form-section textarea{resize:vertical;min-height:5rem;padding:.7rem;border:1px solid #cbd1dc;border-radius:8px;background:#fff;color:#202838}.note-section{margin:1.25rem 0 1.5rem!important;padding:1rem!important;border:2px solid #e9b949!important;border-top:5px solid #d88900!important;background:linear-gradient(135deg,#fffaf0,#fff3d6)!important;box-shadow:0 6px 18px #d8890022}.special-note-details summary{display:flex;align-items:center;gap:.75rem;cursor:pointer;list-style:none;padding:.15rem}.special-note-details summary::-webkit-details-marker{display:none}.special-note-heading{display:grid;gap:.18rem;flex:1}.special-note-heading strong{color:#9a5b00;font-size:1rem}.special-note-heading small{color:#806b4c;font-size:.78rem}.special-note-chevron{display:grid;place-items:center;width:2rem;height:2rem;border-radius:7px;background:#d88900;color:#fff;font-size:1.2rem;font-weight:900;line-height:1;transition:transform .15s ease}.special-note-details:not([open]) .special-note-chevron{transform:rotate(180deg)}.note-fields{display:grid;grid-template-columns:minmax(0,1fr);padding:1rem .15rem .15rem}.special-note-field{display:grid;gap:.35rem}.special-note-field>span{font-size:.85rem;font-weight:700;color:#202838}`;
  panel.querySelector('style').textContent += `.shipment-page .customer-grid{display:flex!important;flex-direction:column!important;align-items:stretch!important;width:100%!important;gap:1rem!important;padding:0!important;border:0!important;background:transparent!important}.shipment-page .customer-grid>.customer-form-section,.shipment-page .customer-grid>.route-details-grid{width:100%!important;min-width:0!important;grid-column:1/-1!important}.customer-form-section{min-width:0;padding:1.25rem;border:1px solid #dfe3e8;border-radius:14px;background:#fff}.customer-form-section label,.customer-grid .customer-form-section label:nth-child(n){grid-column:auto!important;min-width:0;width:100%}.customer-form-section input{width:100%;min-width:0}.form-section-heading{display:flex;align-items:center;gap:.75rem;margin-bottom:1rem}.form-section-heading h3{margin:0;color:#202838;font-size:1rem}.form-section-heading p{margin:.15rem 0 0;color:#687086;font-size:.78rem}.form-section-icon{display:grid;place-items:center;flex:0 0 2.25rem;height:2.25rem;border-radius:10px;background:#fff4a8;color:#443d00;font-size:1rem;font-weight:850}.customer-identity-fields{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:1rem 1.25rem}.customer-grid .customer-form-section .billing-email-field{grid-column:1/-1!important}.billing-email-field small{color:#687086;font-size:.75rem;font-weight:500}.route-details-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:1rem}.route-card{background:#fbfcfe}.pickup-card{border-top:3px solid #d5bd00}.delivery-card{border-top:3px solid #64748b}.route-fields{display:grid;grid-template-columns:minmax(0,1fr);gap:1rem}.pricing-fields{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:1rem 1.25rem}@media(max-width:1050px){.customer-identity-fields{grid-template-columns:repeat(2,minmax(0,1fr))}.customer-grid .customer-form-section .billing-email-field{grid-column:1/-1!important}}@media(max-width:760px){.customer-form-section{padding:1rem}.customer-identity-fields,.route-details-grid,.pricing-fields{grid-template-columns:minmax(0,1fr)}.customer-grid .customer-form-section .billing-email-field{grid-column:auto!important}.form-section-heading{margin-bottom:.85rem}}`;
  panel.querySelector('style').textContent += `.item-form{display:grid!important;grid-template-columns:repeat(4,minmax(7rem,1fr)) minmax(14rem,2fr) max-content!important;column-gap:1.5rem!important;row-gap:1rem!important}.item-form label{min-width:0}.item-form button{align-self:end;white-space:nowrap}@media(max-width:1100px){.item-form{grid-template-columns:repeat(3,minmax(8rem,1fr))!important}.item-form .description-field{grid-column:span 2!important}}@media(max-width:700px){.item-form{grid-template-columns:repeat(2,minmax(0,1fr))!important;column-gap:1rem!important}.item-form .description-field{grid-column:span 2!important}.item-form button{grid-column:span 2;width:100%}}@media(max-width:420px){.item-form,.item-form .description-field,.item-form button{grid-template-columns:1fr!important;grid-column:span 1!important}}`;
  panel.querySelector('style').textContent += `.item-form input{width:100%!important;min-width:0!important}.item-form label{width:100%;overflow:hidden}@media(min-width:701px){.items-table{display:table!important;width:100%!important;overflow:visible!important;table-layout:auto}.items-table th,.items-table td{white-space:normal}}@media(max-width:700px){.items-table{display:block;width:100%;overflow-x:auto;white-space:nowrap}}`;
  panel.querySelector('style').textContent += `.customer-list{border:1px solid #d9dde5;border-radius:10px;overflow:visible}.customer-row{display:flex;align-items:center;border-bottom:1px solid #e7e9ef;background:#fff}.customer-row:last-child{border-bottom:0}.customer-load{flex:1;display:flex;align-items:center;justify-content:space-between;text-align:left;background:transparent;color:#1d2433;border-radius:0;margin:0!important;padding:.8rem 1rem}.customer-load:hover,.customer-load:focus-visible{background:#fff8c7}.customer-load small{display:block;margin-top:.15rem;color:#687086;font-weight:500}.load-arrow{font-size:1.75rem;color:#687086}.customer-menu{position:relative;margin-right:.5rem}.customer-menu summary{list-style:none;cursor:pointer;border-radius:7px;padding:.35rem .65rem;font-size:1.4rem;line-height:1;color:#4e5668}.customer-menu summary::-webkit-details-marker{display:none}.customer-menu[open] summary{background:#e8ebf0}.customer-menu button{position:absolute;z-index:2;right:0;top:2.4rem;width:max-content;margin:0!important;background:#fff;color:#a72a22;border:1px solid #f2c5c1;box-shadow:0 6px 18px #25304722}.customer-menu button:hover{background:#fce8e6}@media(max-width:600px){.customer-load{padding:.75rem}.customer-load small{font-size:.78rem}}`;
  panel.querySelector('style').textContent += `.customer-list-panel{border:1px solid #d9dde5;border-radius:10px;background:#fff}.customer-list-panel>summary{display:flex;justify-content:space-between;align-items:center;cursor:pointer;padding:.85rem 1rem;font-weight:700;list-style:none}.customer-list-panel>summary::-webkit-details-marker{display:none}.customer-list-panel[open]>summary{border-bottom:1px solid #d9dde5}.list-chevron{font-size:1.35rem;transition:transform .15s}.customer-list-panel[open] .list-chevron{transform:rotate(180deg)}.customer-count{display:inline-grid;place-items:center;min-width:1.5rem;height:1.5rem;margin-left:.35rem;border-radius:999px;background:#e8ebf0;font-size:.78rem}.customer-list-content{padding:1rem}.customer-search{display:grid;gap:.35rem;margin:0 0 .75rem;font-size:.85rem}.customer-search input{width:100%}`;
  showDraftItemStarter(panel);
  clarifyPricingLabels(panel);
  installShipmentPageEnhancements(panel);
  const customerActions = panel.querySelector('.customer-actions');
  customerActions.prepend(customerActions.querySelector('#new-customer'));
  customerActions.querySelector('button:not([type="button"])').setAttribute('form', 'consignment-form');
  const pageActionBar = document.createElement('footer');
  pageActionBar.className = 'page-action-bar';
  pageActionBar.append(customerActions);
  panel.append(pageActionBar);
  pageActionBar.before(noteSection);
  applyShipmentHeaderActionStyles(panel);
  panel.querySelector('style').textContent += `.shipment-header-actions{align-items:center}.shipment-header-actions #customer-switcher,.shipment-header-actions #back-to-dashboard{height:56px!important;min-height:56px!important;box-sizing:border-box!important}.shipment-header-actions #customer-switcher{display:flex;align-items:center;gap:.55rem;min-width:230px;text-align:left;color:#3b3600!important;border:1px solid #d5bd00!important;background:#fff4a8!important;box-shadow:0 3px 10px #b29e001c}.shipment-header-actions #customer-switcher:hover{border-color:#b29e00!important;background:#ffed70!important}.shipment-header-actions #customer-switcher small{display:block;margin-top:.12rem;color:#6b6200!important;font-size:.68rem;font-weight:500}.shipment-header-actions #customer-switcher .customer-switcher-label{display:block;max-width:155px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.shipment-header-actions #back-to-dashboard{display:inline-flex;align-items:center;justify-content:center;min-width:185px;color:#fff!important;border:1px solid #17324f!important;background:#17324f!important;box-shadow:0 3px 10px #17324f26}.shipment-header-actions #back-to-dashboard:hover{border-color:#254a70!important;background:#254a70!important}.shipment-page>.saved-customers{position:fixed;z-index:30;top:0;right:0;bottom:0;width:min(390px,calc(100% - 1rem));margin:0!important;padding:1.25rem!important;border:0!important;border-left:1px solid #e5d36a!important;border-radius:0!important;background:#fffbea!important;box-shadow:-18px 0 45px #18243726;transform:translateX(105%);transition:transform .2s ease;overflow:auto}.shipment-page>.saved-customers.is-open{transform:translateX(0)}.shipment-page>.saved-customers .customer-drawer-heading{display:flex;align-items:center;justify-content:space-between;gap:1rem;margin:0 0 .9rem}.shipment-page>.saved-customers .customer-drawer-heading h3{margin:0;color:#3b3600}.shipment-page>.saved-customers .customer-drawer-close{position:static;flex:0 0 32px;width:32px;height:32px;padding:0;border:1px solid #e0cf66;border-radius:7px;background:#fff;color:#6b6200;font-size:1.25rem;line-height:1}.shipment-page>.saved-customers .customer-list-content{padding:0}.shipment-page>.saved-customers .customer-list-panel{margin-top:.7rem;border-color:#e5d36a;background:#fff7bf}.shipment-page>.saved-customers .customer-list-panel>summary{background:#fff4a8;color:#3b3600}.shipment-page>.saved-customers .customer-search{margin-top:.75rem}.shipment-page>.saved-customers .customer-search input{border-color:#e0cf66;background:#fff}.shipment-page>.saved-customers .customer-row{background:#fff;border-radius:8px;margin-bottom:.4rem;border:1px solid #eadf9b}.shipment-page>.saved-customers .customer-row:hover{border-color:#cbb400;background:#fff9d6}.shipment-page>.saved-customers .customer-row:first-child{border-left:3px solid #d5bd00}.shipment-page>.saved-customers .customer-load{color:#3b3600}.shipment-page>.saved-customers .customer-menu button{z-index:31}@media(max-width:600px){.shipment-header-actions #customer-switcher{min-width:0;flex:1}.shipment-header-actions #back-to-dashboard{min-width:0;flex:0 0 auto}}`;
  document.querySelector('#customer-switcher').onclick = () => panel.querySelector('.saved-customers')?.classList.add('is-open');
  panel.querySelector('.customer-drawer-close').onclick = () => panel.querySelector('.saved-customers')?.classList.remove('is-open');
  renderDocumentActions();
  enableCustomerAutofill(panel.querySelector('#consignment-form'));
  enableExistingCustomerSearch(panel.querySelector('#consignment-form'));
  enableCustomerEnterNavigation(panel.querySelector('#consignment-form'));
  panel.querySelector('#consignment-form').addEventListener('submit', async event => { event.preventDefault(); const values = Object.fromEntries(new FormData(event.currentTarget)); values.allItemsEntered = Boolean(event.currentTarget.elements.allItemsEntered?.checked); const wasNewCustomer = !activeConsignment; try { activeConsignment = await api(`/api/shipments/${shipment.id}/consignments`, { method: 'POST', body: JSON.stringify(values) }); while (draftItems.length) { activeConsignment = await api(`/api/consignments/${activeConsignment.id}/items`, { method: 'POST', body: JSON.stringify(draftItems[0]) }); draftItems.shift(); } editingDraftItemIndex = null; renderItems(); await refreshSavedCustomers(panel, shipment); showToast(`${activeConsignment.customer_ref} — ${activeConsignment.customer_name} ${wasNewCustomer ? 'saved' : 'updated'} successfully.`); } catch (error) { message(event.currentTarget, error.message); } });
  panel.querySelector('#customer-search')?.addEventListener('input', event => { const query = event.currentTarget.value.trim().toLowerCase(); panel.querySelectorAll('.customer-row').forEach(row => row.classList.toggle('hidden', !row.dataset.customerSearch.includes(query))); });
  setupCustomerPaymentFilter(panel.querySelector('.saved-customers'), consignments);
  panel.querySelectorAll('[data-consignment]').forEach(button => button.onclick = async () => { draftItems = []; editingDraftItemIndex = null; activeConsignment = await api(`/api/consignments/${button.dataset.consignment}`); fillForm(activeConsignment); renderItems(); panel.querySelector('.saved-customers')?.classList.remove('is-open'); panel.querySelector('#customer-list-panel')?.removeAttribute('open'); });
  panel.querySelectorAll('[data-remove-consignment]').forEach(button => button.onclick = () => showRemoveCustomerDialog(button.dataset.removeConsignment, button.dataset.customerRef));
  panel.querySelector('#new-customer').onclick = () => { activeConsignment = null; updateCustomerSwitcher(null); draftItems = []; editingDraftItemIndex = null; panel.querySelector('.saved-customers')?.classList.remove('is-open'); panel.querySelector('#consignment-form').reset(); panel.querySelector('#consignment-form').elements.ratePerCubic.value = '530'; panel.querySelector('#item-editor').innerHTML = '<p class="item-empty-state">Add delivery items before saving the customer.</p>'; showDraftItemStarter(panel); renderDocumentActions(); };
}

function setupCustomerPaymentFilter(section, consignments) {
  const content = section?.querySelector('.customer-list-content');
  if (!content) return;
  if (!document.querySelector('#customer-payment-filter-styles')) document.head.insertAdjacentHTML('beforeend', '<style id="customer-payment-filter-styles">.customer-payment-filter{display:grid;gap:.35rem;margin:0 0 .75rem;font-size:.85rem}.customer-payment-filter select{width:100%;padding:.65rem;border:1px solid #d9dde5;border-radius:7px;background:#fff;font:inherit;font-weight:600;color:#202838}.customer-row.hidden{display:none!important}</style>');
  const filter = document.createElement('label');
  filter.className = 'customer-payment-filter';
  filter.innerHTML = '<span>Payment status</span><select aria-label="Filter customers by payment status"><option value="ALL">All</option><option value="PAID">Paid</option><option value="UNPAID">Unpaid</option><option value="PARTIALLY_PAID">Partially paid</option></select>';
  content.prepend(filter);
  section.querySelectorAll('.customer-row').forEach(row => {
    const consignment = consignments.find(item => item.id === row.querySelector('[data-consignment]')?.dataset.consignment);
    row.dataset.paymentStatus = consignment?.payment_status || 'UNPAID';
  });
  const apply = () => {
    const query = section.querySelector('#customer-search')?.value.trim().toLowerCase() || '';
    const paymentStatus = filter.querySelector('select').value;
    section.querySelectorAll('.customer-row').forEach(row => row.classList.toggle('hidden', Boolean(query && !row.dataset.customerSearch.includes(query)) || (paymentStatus !== 'ALL' && row.dataset.paymentStatus !== paymentStatus)));
  };
  filter.querySelector('select').addEventListener('change', apply);
  section.querySelector('#customer-search')?.addEventListener('input', apply);
}

function showDraftItemStarter(panel) {
  const emptyState = panel.querySelector('#item-editor .item-empty-state');
  if (!emptyState || emptyState.querySelector('#start-draft-items')) return;
  emptyState.insertAdjacentHTML('beforeend', '<button type="button" id="start-draft-items" class="draft-items-start">Add items</button>');
  emptyState.querySelector('#start-draft-items').onclick = renderDraftItems;
}

async function refreshSavedCustomers(panel, shipment) {
  const consignments = await api(`/api/shipments/${shipment.id}/consignments`);
  const section = panel.querySelector('.saved-customers');
  section.innerHTML = `<div class="customer-drawer-heading"><h3>Choose customer</h3><button type="button" class="customer-drawer-close" aria-label="Close customer list">×</button></div><div id="consignments">${consignments.length ? `<details id="customer-list-panel" class="customer-list-panel" open><summary><span>Customer list <span class="customer-count">${consignments.length}</span></span><span class="list-chevron" aria-hidden="true">⌄</span></summary><div class="customer-list-content"><label class="customer-search">Search customers<input id="customer-search" type="search" placeholder="Reference or name"></label><div class="customer-list">${consignments.map(c => `<div class="customer-row" data-customer-search="${escapeHtml(`${c.customer_ref} ${c.customer_name}`.toLowerCase())}"><button type="button" class="customer-load" data-consignment="${c.id}"><span><strong>${escapeHtml(c.customer_ref)} — ${escapeHtml(c.customer_name)}</strong><small>Load customer delivery</small></span><span class="load-arrow" aria-hidden="true">›</span></button><details class="customer-menu"><summary aria-label="Actions for ${escapeHtml(c.customer_ref)}">⋮</summary><button type="button" data-remove-consignment="${c.id}" data-customer-ref="${escapeHtml(c.customer_ref)}">Remove from shipment</button></details></div>`).join('')}</div></div></details>` : '<p>No customers added yet.</p>'}</div>`;
  setupCustomerPaymentFilter(section, consignments);
  section.querySelector('.customer-drawer-close').onclick = () => section.classList.remove('is-open');
  section.querySelector('#customer-list-panel')?.removeAttribute('open');
  section.querySelector('#customer-search')?.addEventListener('input', event => {
    const query = event.currentTarget.value.trim().toLowerCase();
    section.querySelectorAll('.customer-row').forEach(row => row.classList.toggle('hidden', !row.dataset.customerSearch.includes(query)));
  });
  section.querySelectorAll('[data-consignment]').forEach(button => button.onclick = async () => {
    draftItems = [];
    editingDraftItemIndex = null;
    activeConsignment = await api(`/api/consignments/${button.dataset.consignment}`);
    fillForm(activeConsignment);
    renderItems();
    section.classList.remove('is-open');
    section.querySelector('#customer-list-panel')?.removeAttribute('open');
  });
  section.querySelectorAll('[data-remove-consignment]').forEach(button => button.onclick = () => showRemoveCustomerDialog(button.dataset.removeConsignment, button.dataset.customerRef));
}

function decorateAdminDeliveryStatuses(panel, consignments, shipment) {
  const deliveredCount = consignments.filter(consignment => consignment.delivery_status === 'DELIVERED').length;
  const percentage = consignments.length ? Math.round(deliveredCount / consignments.length * 100) : 0;
  const heading = panel.querySelector('.saved-customers > h3');
  heading.insertAdjacentHTML('afterend', `<div class="admin-delivery-summary"><div><strong>${deliveredCount} of ${consignments.length}</strong><span>customers delivered</span></div><div class="admin-progress-track"><span style="width:${percentage}%"></span></div><div class="admin-delivery-filters" role="group" aria-label="Filter delivery status"><button class="active" data-admin-delivery-filter="ALL">All ${consignments.length}</button><button data-admin-delivery-filter="PENDING">Remaining ${consignments.length - deliveredCount}</button><button data-admin-delivery-filter="DELIVERED">Delivered ${deliveredCount}</button></div></div>`);

  panel.querySelectorAll('.customer-row').forEach(row => {
    const loadButton = row.querySelector('[data-consignment]');
    const consignment = consignments.find(item => item.id === loadButton.dataset.consignment);
    if (!consignment) return;
    const delivered = consignment.delivery_status === 'DELIVERED';
    row.dataset.deliveryStatus = consignment.delivery_status;
    row.classList.toggle('delivered', delivered);
    loadButton.querySelector('strong').insertAdjacentHTML('afterend', `<span class="delivery-badge ${delivered ? 'delivered' : 'pending'}">${delivered ? 'Delivered' : 'Remaining'}</span>`);
    loadButton.querySelector('small').textContent = delivered ? deliveredAudit(consignment) : 'Waiting for delivery';
    const menu = row.querySelector('.customer-menu');
    const statusButton = document.createElement('button');
    statusButton.type = 'button';
    statusButton.className = 'delivery-status-menu-action';
    statusButton.textContent = delivered ? 'Reopen delivery' : 'Mark as delivered';
    statusButton.onclick = event => {
      event.stopPropagation();
      if (delivered) reopenDelivery(consignment, () => openShipment(shipment, false));
      else confirmDelivery(consignment, () => openShipment(shipment, false));
    };
    menu.append(statusButton);
  });

  panel.querySelectorAll('[data-admin-delivery-filter]').forEach(button => button.onclick = () => {
    panel.querySelectorAll('[data-admin-delivery-filter]').forEach(filter => filter.classList.toggle('active', filter === button));
    panel.querySelectorAll('.customer-row').forEach(row => row.classList.toggle('hidden', button.dataset.adminDeliveryFilter !== 'ALL' && row.dataset.deliveryStatus !== button.dataset.adminDeliveryFilter));
  });
}

async function reopenDelivery(consignment, onSuccess) {
  if (!confirm(`Reopen delivery for ${consignment.customer_ref} — ${consignment.customer_name}?`)) return;
  try {
    await api(`/api/consignments/${consignment.id}/delivery-status`, { method: 'PATCH', body: JSON.stringify({ status: 'PENDING' }) });
    await onSuccess();
  } catch (error) { alert(error.message); }
}

function enableCustomerAutofill(form) {
  let lookupId = 0;
  const reference = form.elements.customerRef;
  reference.addEventListener('change', async () => {
    const value = reference.value.trim();
    if (!value) return;
    const requestId = ++lookupId;
    try {
      const customer = await api(`/api/customers/by-reference/${encodeURIComponent(value)}`);
      if (requestId !== lookupId || reference.value.trim() !== value) return;
      const values = { customerName:customer.customer_name, customerId:customer.customer_id, billingEmail:customer.billing_email, pickupContactName:customer.pickup_contact_name, germanAddress:customer.german_address, deliveryContactName:customer.delivery_contact_name, sriLankanAddress:customer.sri_lankan_address, phoneDE:customer.phone_de, phoneLK:customer.phone_lk };
      Object.entries(values).forEach(([key, fieldValue]) => form.elements[key].value = fieldValue || '');
    } catch (error) {
      if (error.message !== 'Customer not found.') message(form, error.message);
    }
  });
}

function customerFormValues(customer) {
  return { customerRef:customer.customer_ref, customerName:customer.customer_name, customerId:customer.customer_id, billingEmail:customer.billing_email, pickupContactName:customer.pickup_contact_name, germanAddress:customer.german_address, deliveryContactName:customer.delivery_contact_name, sriLankanAddress:customer.sri_lankan_address, phoneDE:customer.phone_de, phoneLK:customer.phone_lk };
}

function applyCustomerToForm(form, customer) {
  Object.entries(customerFormValues(customer)).forEach(([name, value]) => { if (form.elements[name]) form.elements[name].value = value || ''; });
}

function enableExistingCustomerSearch(form) {
  const search = document.createElement('section');
  search.className = 'existing-customer-search';
  search.innerHTML = '<label>Find existing customer<input type="search" placeholder="Search by name, reference, phone or customer ID" autocomplete="off"></label><div class="existing-customer-results hidden"></div>';
  form.querySelector('.customer-grid').before(search);
  form.closest('.shipment-page').querySelector('style').textContent += `.existing-customer-search{position:relative;margin:0 0 1.5rem;padding:1rem;border:1px solid #d9dde5;border-radius:10px;background:#f8f9fb}.existing-customer-search label{max-width:100%}.existing-customer-results{position:absolute;z-index:5;top:calc(100% - .6rem);left:1rem;right:1rem;overflow:auto;max-height:300px;border:1px solid #cbd1dc;border-radius:9px;background:#fff;box-shadow:0 10px 28px #25304722}.existing-customer-result{display:flex;width:100%;align-items:center;justify-content:space-between;border-radius:0;border-bottom:1px solid #e8ebf0;background:#fff;color:#1d2433;text-align:left}.existing-customer-result:last-child{border-bottom:0}.existing-customer-result:hover,.existing-customer-result:focus-visible{background:#fff8c7}.existing-customer-result span,.existing-customer-result small{display:block}.existing-customer-result small{margin-top:.2rem;color:#687086;font-weight:500}.existing-customer-empty{margin:0;padding:1rem;color:#687086}`;
  const input = search.querySelector('input');
  const results = search.querySelector('.existing-customer-results');
  let timer;
  let requestId = 0;
  input.addEventListener('input', () => {
    clearTimeout(timer);
    const query = input.value.trim();
    if (!query) { requestId += 1; results.classList.add('hidden'); results.innerHTML = ''; return; }
    timer = setTimeout(async () => {
      try {
        const id = ++requestId;
        const customers = await api(`/api/customers?search=${encodeURIComponent(query)}`);
        if (id !== requestId || input.value.trim() !== query) return;
        results.innerHTML = customers.length ? customers.map((customer, index) => `<button type="button" class="existing-customer-result" data-customer-index="${index}"><span><strong>${escapeHtml(customer.customer_ref)} — ${escapeHtml(customer.customer_name)}</strong><small>${escapeHtml(customer.phone_de || customer.phone_lk || 'No phone number')}</small></span><span aria-hidden="true">Select ›</span></button>`).join('') : '<p class="existing-customer-empty">No matching customer found. Continue below to add a new customer.</p>';
        results.classList.remove('hidden');
        results.querySelectorAll('[data-customer-index]').forEach(button => button.onclick = () => {
          applyCustomerToForm(form, customers[Number(button.dataset.customerIndex)]);
          input.value = `${customers[Number(button.dataset.customerIndex)].customer_ref} — ${customers[Number(button.dataset.customerIndex)].customer_name}`;
          results.classList.add('hidden');
          form.elements.ratePerCubic.focus();
        });
      } catch (error) { message(form, error.message); }
    }, 200);
  });
}

function showRemoveCustomerDialog(consignmentId, customerRef) {
  const dialog = document.createElement('dialog');
  dialog.style.cssText = 'border:0;border-radius:12px;padding:1.5rem;max-width:380px;width:calc(100% - 2rem);box-shadow:0 16px 48px #1d243366';
  dialog.innerHTML = `<form id="remove-customer-form"><h2>Remove customer?</h2><p>Remove <strong>${escapeHtml(customerRef)}</strong> from this shipment only. Their saved customer details will remain available for future shipments.</p><label>Enter your password to confirm<input name="password" type="password" autocomplete="current-password" required autofocus></label><div style="display:flex;justify-content:flex-end;gap:.75rem;margin-top:1.25rem"><button type="button" class="secondary" id="cancel-remove-customer">Cancel</button><button style="background:#b42318;color:#fff">Remove customer</button></div></form>`;
  document.body.append(dialog);
  const form = dialog.querySelector('#remove-customer-form');
  dialog.querySelector('#cancel-remove-customer').onclick = () => dialog.close();
  dialog.addEventListener('close', () => dialog.remove());
  form.addEventListener('submit', async event => {
    event.preventDefault();
    try {
      await api(`/api/consignments/${consignmentId}`, { method: 'DELETE', body: JSON.stringify(Object.fromEntries(new FormData(form))) });
      dialog.close();
      if (activeConsignment?.id === consignmentId) activeConsignment = null;
      await openShipment(activeShipment, false);
    } catch (error) { message(form, error.message); }
  });
  dialog.showModal();
}

function enableCustomerEnterNavigation(form) {
  const fields = ['customerRef', 'customerName', 'customerId', 'billingEmail', 'pickupContactName', 'germanAddress', 'phoneDE', 'deliveryContactName', 'sriLankanAddress', 'phoneLK', 'ratePerCubic', 'deliveryCharge'].map(name => form.elements[name]);
  const submitButton = form.querySelector('button:not([type="button"])');
  form.addEventListener('keydown', event => {
    if (!fields.includes(event.target)) return;
    const currentIndex = fields.indexOf(event.target);
    if (event.key === 'Enter') {
      event.preventDefault();
      const next = fields[currentIndex + 1] || submitButton;
      next?.focus();
    }
    if (event.key === 'Backspace' && event.target.value === '' && currentIndex > 0) {
      event.preventDefault();
      const previous = fields[currentIndex - 1];
      previous.focus();
      if (previous.type !== 'number') previous.setSelectionRange?.(previous.value.length, previous.value.length);
    }
  });
}

async function showOverview(shipmentId = '') {
  stopDeliveryStatusRefresh();
  document.querySelector('#overview-panel').classList.remove('hidden');
  document.querySelector('#shipment-workspace').classList.add('hidden');
  document.querySelector('#settings-panel').classList.add('hidden');
  document.querySelector('#employees-panel').classList.add('hidden');
  document.querySelector('#tracking-panel').classList.add('hidden');
  document.querySelector('#delivery-status-panel')?.classList.add('hidden');
  document.querySelector('#customers-panel')?.classList.add('hidden');
  document.querySelector('#administrators-panel')?.classList.add('hidden');
  const panel = document.querySelector('#overview-panel');
  panel.innerHTML = '<section class="card overview-loading">Loading your operations overview…</section>';
  try {
    const data = await api(`/api/overview${shipmentId ? `?shipmentId=${encodeURIComponent(shipmentId)}` : ''}`);
    const m = data.metrics;
    const money = value => new Intl.NumberFormat('en-IE', { style: 'currency', currency: 'EUR' }).format(Number(value || 0));
    const statusLabel = value => value === 'DELIVERED' ? 'Delivered' : value === 'DELAYED' ? 'Delayed' : value === 'ARRIVING_SOON' ? 'Arriving soon' : value === 'IN_TRANSIT' ? 'In transit' : 'Not updated';
    const statusClass = value => String(value || '').toLowerCase().replace('_', '-');
    const hour = new Date().getHours();
    const greeting = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
    const operatorName = currentUser?.full_name || currentUser?.username || 'there';
    const totalDeliveries = m.delivered_deliveries + m.pending_deliveries;
    const deliveredPercent = totalDeliveries ? Math.round(m.delivered_deliveries / totalDeliveries * 100) : 0;
    const deliveredAngle = deliveredPercent * 3.6;
    const paymentPaid = Number(m.payment_paid || 0);
    const paymentPartial = Number(m.payment_partial || 0);
    const paymentUnpaid = Number(m.payment_unpaid || 0);
    const paymentTotal = paymentPaid + paymentPartial + paymentUnpaid;
    const paymentPercent = value => paymentTotal ? Math.round(value / paymentTotal * 100) : 0;
    const cargoRows = (data.cargo_breakdown || []).slice(0, 5);
    const maxCargoVolume = cargoRows.reduce((max, row) => Math.max(max, Number(row.total_cubic) || 0), 0);
    const shipmentOptions = data.shipment_options || [];
    panel.innerHTML = `<style>
      .overview-page{max-width:1400px;margin:0 auto;padding:1.5rem;background:#f7f8fb}.overview-heading{display:flex;align-items:flex-start;justify-content:space-between;gap:1rem;margin-bottom:1.25rem}.overview-heading h2{margin:0;color:#202838;font-size:1.65rem}.overview-heading p{margin:.35rem 0 0;color:#687086}.overview-actions{display:flex;gap:.6rem;flex-wrap:wrap}.overview-actions button{padding:.65rem .8rem;border:1px solid #cbd1dc;border-radius:8px;background:#fff;color:#202838;font-weight:700}.overview-actions button.primary{border-color:#cbb400;background:#f0d405}.overview-metrics{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:.8rem;margin-bottom:1rem}.overview-metric{padding:1rem 1.1rem;border:1px solid #e2e7ed;border-radius:12px;background:#fff;box-shadow:0 3px 14px #2530470b}.overview-metric small,.overview-metric strong{display:block}.overview-metric small{color:#687086;font-size:.76rem}.overview-metric strong{margin-top:.35rem;color:#202838;font-size:1.55rem}.overview-metric span{display:block;margin-top:.35rem;color:#38815d;font-size:.72rem;font-weight:700}.overview-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:1rem}.overview-card{min-width:0;border:1px solid #e2e7ed;border-radius:12px;background:#fff;box-shadow:0 3px 14px #2530470b}.overview-card.wide{grid-column:1/-1}.overview-card-head{display:flex;align-items:center;justify-content:space-between;gap:.8rem;padding:1rem 1.1rem;border-bottom:1px solid #edf0f3}.overview-card-head h3{margin:0;color:#202838;font-size:1rem}.overview-card-head span{color:#687086;font-size:.74rem}.overview-card-body{padding:1rem 1.1rem}.overview-progress-row{display:grid;grid-template-columns:minmax(120px,1fr) 2fr auto;align-items:center;gap:.8rem;padding:.75rem 0;border-bottom:1px solid #edf0f3}.overview-progress-row:last-child{border-bottom:0}.overview-progress-row strong,.overview-progress-row small{display:block}.overview-progress-row small{margin-top:.2rem;color:#687086;font-size:.72rem}.overview-progress{height:8px;overflow:hidden;border-radius:99px;background:#edf0f3}.overview-progress span{display:block;height:100%;border-radius:inherit;background:#35a975}.overview-progress-row em{color:#687086;font-size:.72rem;font-style:normal;white-space:nowrap}.overview-chart-layout{display:flex;align-items:center;justify-content:center;gap:1.6rem;min-height:190px}.overview-donut{display:grid;place-items:center;width:150px;height:150px;border-radius:50%;background:conic-gradient(#35a975 0deg var(--delivered-angle),#f0d405 var(--delivered-angle) 360deg);position:relative;flex:0 0 auto}.overview-donut::after{content:"";position:absolute;width:102px;height:102px;border-radius:50%;background:#fff}.overview-donut-label{z-index:1;text-align:center}.overview-donut-label strong,.overview-donut-label small{display:block}.overview-donut-label strong{color:#202838;font-size:1.65rem}.overview-donut-label small{color:#687086;font-size:.7rem}.overview-chart-legend{display:grid;gap:.85rem;min-width:145px}.overview-legend-item{display:grid;grid-template-columns:auto 1fr auto;align-items:center;gap:.5rem;color:#687086;font-size:.76rem}.overview-legend-dot{width:10px;height:10px;border-radius:50%;background:#35a975}.overview-legend-dot.pending{background:#f0d405}.overview-legend-item strong{color:#202838}.overview-activity{display:grid;gap:.65rem}.overview-activity-row{display:flex;align-items:center;justify-content:space-between;gap:.8rem;padding:.65rem 0;border-bottom:1px solid #edf0f3}.overview-activity-row:last-child{border-bottom:0}.overview-activity-row strong,.overview-activity-row small{display:block}.overview-activity-row small{margin-top:.2rem;color:#687086;font-size:.72rem}.overview-badge{padding:.3rem .5rem;border-radius:999px;color:#286b4d;background:#e8f7ee;font-size:.68rem;font-weight:800;white-space:nowrap}.overview-badge.pending{color:#936111;background:#fff3d9}.overview-badge.paid{color:#286b4d;background:#e8f7ee}.overview-badge.partial{color:#2865a1;background:#e7f1fb}.overview-alert{display:flex;align-items:center;justify-content:space-between;gap:.8rem;padding:.7rem 0;border-bottom:1px solid #edf0f3}.overview-alert:last-child{border-bottom:0}.overview-alert strong,.overview-alert small{display:block}.overview-alert small{margin-top:.2rem;color:#687086;font-size:.72rem}.overview-empty{padding:.8rem 0;color:#687086;font-size:.8rem}.overview-loading{margin:1.5rem}.overview-page .delayed{color:#a52a22;background:#fdeceb}.overview-page .arriving-soon{color:#936111;background:#fff3d9}.overview-page .not-updated{color:#687086;background:#edf0f3}@media(max-width:1000px){.overview-metrics{grid-template-columns:repeat(2,minmax(0,1fr))}.overview-grid{grid-template-columns:1fr}}@media(max-width:600px){.overview-page{padding:1rem}.overview-heading{flex-direction:column}.overview-metrics{grid-template-columns:1fr}.overview-progress-row{grid-template-columns:1fr;gap:.35rem}.overview-chart-layout{flex-direction:column;gap:1rem}}
    </style><main class="overview-page"><header class="overview-heading"><div><h2>${greeting}, ${escapeHtml(operatorName)}</h2><p>Here is your latest cargo activity.</p></div><div class="overview-actions"><button type="button" data-overview-action="open-shipment">Open shipment</button><button type="button" class="primary" data-overview-action="shipment">+ New shipment</button><button type="button" data-overview-action="bulk-packing">Packing lists PDF</button><button type="button" data-overview-action="bulk-invoices">Invoices PDF</button><button type="button" data-overview-action="bulk-customers">Customer list PDF</button></div></header><section class="overview-metrics"><article class="overview-metric"><small>Active shipments</small><strong>${m.active_shipments}</strong><span>${m.total_shipments} total shipments</span></article><article class="overview-metric"><small>Customers</small><strong>${m.customers}</strong><span>${m.total_items} items recorded</span></article><article class="overview-metric"><small>Pending deliveries</small><strong>${m.pending_deliveries}</strong><span>${m.delivered_deliveries} delivered</span></article><article class="overview-metric"><small>Outstanding balance</small><strong>${money(m.outstanding)}</strong><span>${money(m.total_paid)} paid so far</span></article></section><section class="overview-grid"><article class="overview-card"><div class="overview-card-head"><h3>Shipment progress</h3><span>${data.shipment_progress.length} active shipments</span></div><div class="overview-card-body">${data.shipment_progress.map(row => { const percent = row.customers ? Math.round(row.delivered / row.customers * 100) : 0; return `<div class="overview-progress-row"><div><strong>${escapeHtml(row.name)}</strong><small>${escapeHtml(row.reference)} · ${row.customers} customers</small></div><div class="overview-progress" role="progressbar" aria-label="${escapeHtml(row.name)} delivery progress" aria-valuenow="${percent}" aria-valuemin="0" aria-valuemax="100"><span style="width:${percent}%"></span></div><em>${row.delivered}/${row.customers} delivered</em></div>`; }).join('') || '<div class="overview-empty">No active shipments yet.</div>'}</div></article><article class="overview-card"><div class="overview-card-head"><h3>Recent activity</h3><span>Latest updates</span></div><div class="overview-card-body overview-activity">${(data.recent_activity || []).slice(0, 5).map(row => `<div class="overview-activity-row"><div><strong>${escapeHtml(row.customer_ref)} · ${escapeHtml(row.customer_name)}</strong><small>${escapeHtml(row.shipment_name)} · ${row.total_items} items</small></div><span class="overview-badge ${row.payment_status === 'PAID' ? 'paid' : row.payment_status === 'PARTIALLY_PAID' ? 'partial' : 'pending'}">${row.payment_status === 'PAID' ? 'Paid' : row.payment_status === 'PARTIALLY_PAID' ? 'Part paid' : 'Payment due'}</span></div>`).join('') || '<div class="overview-empty">No customer activity yet.</div>'}</div></article><article class="overview-card wide"><div class="overview-card-head"><h3>Tracking alerts</h3><span>Review before dispatch</span></div><div class="overview-card-body">${data.tracking_alerts.map(row => `<div class="overview-alert"><div><strong>${escapeHtml(row.container_number)} · ${escapeHtml(row.carrier)}</strong><small>${escapeHtml(row.origin || 'Origin not set')} → ${escapeHtml(row.destination || 'Destination not set')}</small></div><span class="overview-badge ${statusClass(row.status)}">${statusLabel(row.status)}</span></div>`).join('') || '<div class="overview-empty">No tracking alerts. All tracked shipments are up to date.</div>'}</div></article></section></main>`;
    panel.querySelector('style').textContent += '.overview-container-picker{display:flex;align-items:center;gap:.55rem;padding:.55rem .75rem;border:1px solid #d8dee8;border-radius:10px;background:#fff;color:#687086;font-size:.72rem;font-weight:800}.overview-container-picker select{max-width:220px;border:0;background:transparent;color:#202838;font:inherit;outline:0;cursor:pointer}.overview-container-picker option{font-weight:600}.overview-heading .overview-actions{align-items:center}.overview-payment-chart{display:grid;gap:.9rem}.overview-payment-row{display:grid;grid-template-columns:105px 1fr 30px;align-items:center;gap:.65rem;color:#687086;font-size:.75rem}.overview-payment-track{height:9px;overflow:hidden;border-radius:99px;background:#edf0f3}.overview-payment-track span{display:block;height:100%;border-radius:inherit}.overview-payment-track .paid{background:#35a975}.overview-payment-track .partial{background:#4e91d9}.overview-payment-track .unpaid{background:#f0d405}.overview-payment-row strong{color:#202838;text-align:right}';
    const originalBulkButtons = panel.querySelectorAll('[data-overview-action^="bulk-"]');
    originalBulkButtons.forEach(button => button.remove());
    const documentActions = document.createElement('section');
    documentActions.className = 'overview-card wide overview-document-actions';
    documentActions.innerHTML = '<div class="overview-card-head"><h3>Shipment documents</h3><span>Download documents for the selected shipment</span></div><div class="overview-card-body overview-document-buttons"><button type="button" data-overview-action="bulk-packing">Packing lists PDF</button><button type="button" data-overview-action="bulk-invoices">Invoices PDF</button><button type="button" data-overview-action="bulk-customers">Customer list PDF</button></div>';
    panel.querySelector('.overview-page').append(documentActions);
    panel.querySelector('style').textContent += '.overview-document-actions{margin-top:1rem}.overview-document-buttons{display:flex;gap:.7rem;flex-wrap:wrap}.overview-document-buttons button{padding:.7rem 1rem;border:1px solid #cbd1dc;border-radius:8px;background:#fff;color:#202838;font-weight:700;cursor:pointer;transition:filter .15s ease,transform .15s ease}.overview-document-buttons button:hover{filter:brightness(.96);transform:translateY(-1px)}.overview-document-buttons [data-overview-action="bulk-packing"]{border-color:#8fb9dc;background:#eaf5ff;color:#175b82}.overview-document-buttons [data-overview-action="bulk-invoices"]{border-color:#8fc9aa;background:#eaf8ef;color:#176b3e}.overview-document-buttons [data-overview-action="bulk-customers"]{border-color:#b7a3df;background:#f3efff;color:#5a3b91}@media(max-width:600px){.overview-document-buttons{display:grid}.overview-document-buttons button{width:100%}}';
    const picker = document.createElement('label');
    picker.className = 'overview-container-picker';
    picker.innerHTML = `<span>Container</span><select aria-label="Select container">${shipmentOptions.map(option => `<option value="${escapeHtml(option.id)}" ${data.selected_shipment?.id === option.id ? 'selected' : ''}>${escapeHtml(option.name)} · ${escapeHtml(option.reference)}</option>`).join('') || '<option value="">No containers</option>'}</select>`;
    panel.querySelector('.overview-actions').prepend(picker);
    picker.querySelector('select').onchange = event => showOverview(event.target.value);
    const metricCards = panel.querySelector('.overview-metrics');
    metricCards.innerHTML = `<article class="overview-metric"><small>Container status</small><strong>${data.selected_shipment?.status || '—'}</strong><span>${escapeHtml(data.selected_shipment?.reference || 'No container selected')}</span></article><article class="overview-metric"><small>Total cubic metres</small><strong>${Number(m.total_cubic || 0).toFixed(3)} m³</strong><span>Across this container</span></article><article class="overview-metric"><small>Items recorded</small><strong>${m.total_items}</strong><span>Across this container</span></article><article class="overview-metric"><small>Invoices issued</small><strong>${m.invoices}</strong><span>Customer documents</span></article>`;
    panel.querySelector('.overview-grid').firstElementChild.insertAdjacentHTML('beforebegin', `<article class="overview-card"><div class="overview-card-head"><h3>Delivery overview</h3><span>${deliveredPercent}% delivered</span></div><div class="overview-card-body overview-chart-layout"><div class="overview-donut" style="--delivered-angle:${deliveredAngle}deg"><div class="overview-donut-label"><strong>${deliveredPercent}%</strong><small>delivered</small></div></div><div class="overview-chart-legend"><div class="overview-legend-item"><span class="overview-legend-dot"></span><span>Delivered</span><strong>${m.delivered_deliveries}</strong></div><div class="overview-legend-item"><span class="overview-legend-dot pending"></span><span>Pending</span><strong>${m.pending_deliveries}</strong></div><div class="overview-legend-item"><span></span><span>Total deliveries</span><strong>${totalDeliveries}</strong></div></div></div></article>`);
    const shipmentHeading = panel.querySelectorAll('.overview-card-head span')[1];
    if (shipmentHeading) shipmentHeading.textContent = cargoRows.length ? 'Largest customers by volume' : 'No customer cargo yet';
    const shipmentCard = panel.querySelectorAll('.overview-card')[1];
    if (shipmentCard) {
      shipmentCard.querySelector('h3').textContent = 'Cargo volume by customer';
      shipmentCard.querySelector('.overview-card-body').innerHTML = cargoRows.map(row => {
        const percent = maxCargoVolume ? Math.round(Number(row.total_cubic) / maxCargoVolume * 100) : 0;
        return `<div class="overview-progress-row"><div><strong>${escapeHtml(row.customer_ref)} · ${escapeHtml(row.customer_name)}</strong><small>${row.total_items} item${row.total_items === 1 ? '' : 's'}</small></div><div class="overview-progress" role="progressbar" aria-label="${escapeHtml(row.customer_name)} cargo volume" aria-valuenow="${percent}" aria-valuemin="0" aria-valuemax="100"><span style="width:${percent}%"></span></div><em>${Number(row.total_cubic).toFixed(3)} m³</em></div>`;
      }).join('') || '<div class="overview-empty">No customer cargo recorded yet.</div>';
    }
    panel.querySelector('.overview-grid').firstElementChild.insertAdjacentHTML('afterend', `<article class="overview-card"><div class="overview-card-head"><h3>Payment status</h3><span>${paymentTotal} customer deliveries</span></div><div class="overview-card-body overview-payment-chart"><div class="overview-payment-row"><span>Paid</span><div class="overview-payment-track"><span class="paid" style="width:${paymentPercent(paymentPaid)}%"></span></div><strong>${paymentPaid}</strong></div><div class="overview-payment-row"><span>Part paid</span><div class="overview-payment-track"><span class="partial" style="width:${paymentPercent(paymentPartial)}%"></span></div><strong>${paymentPartial}</strong></div><div class="overview-payment-row"><span>Unpaid</span><div class="overview-payment-track"><span class="unpaid" style="width:${paymentPercent(paymentUnpaid)}%"></span></div><strong>${paymentUnpaid}</strong></div></div></article>`);
    panel.querySelector('[data-overview-action="shipment"]').onclick = () => { setActiveNavigation('new-shipment'); showNewShipmentForm(); };
    panel.querySelector('[data-overview-action="open-shipment"]').onclick = () => { setActiveNavigation('current-shipment'); showCurrentShipments(); };
    const bulkDownload = type => {
      if (!data.selected_shipment?.id) return showToast('Select a shipment first.', 'error');
      window.open(`/api/shipments/${encodeURIComponent(data.selected_shipment.id)}/bulk-documents?type=${type}`, '_blank');
    };
    panel.querySelector('[data-overview-action="bulk-packing"]').onclick = () => bulkDownload('packing-list');
    panel.querySelector('[data-overview-action="bulk-invoices"]').onclick = () => bulkDownload('invoice');
    panel.querySelector('[data-overview-action="bulk-customers"]').onclick = () => bulkDownload('customer-list');
  } catch (error) { panel.innerHTML = `<section class="card overview-loading"><p class="error">${escapeHtml(error.message)}</p><button type="button" id="retry-overview">Retry</button></section>`; panel.querySelector('#retry-overview').onclick = showOverview; }
}

function showShipmentWorkspace() {
  document.querySelector('#overview-panel')?.classList.add('hidden');
  stopDeliveryStatusRefresh();
  document.querySelector('#settings-panel').classList.add('hidden');
  document.querySelector('#employees-panel').classList.add('hidden');
  document.querySelector('#tracking-panel').classList.add('hidden');
  document.querySelector('#delivery-status-panel')?.classList.add('hidden');
  document.querySelector('#customers-panel')?.classList.add('hidden');
  document.querySelector('#administrators-panel')?.classList.add('hidden');
  document.querySelector('#shipment-workspace').classList.remove('hidden');
}

function showCurrentShipments() {
  showShipmentWorkspace();
  document.querySelector('#shipment-form').classList.add('hidden');
  document.querySelector('#consignment-panel').classList.add('hidden');
  document.querySelector('#shipment-list').classList.remove('hidden');
}

function showNewShipmentForm() {
  showShipmentWorkspace();
  document.querySelector('#shipment-list').classList.add('hidden');
  document.querySelector('#consignment-panel').classList.add('hidden');
  document.querySelector('#shipment-form').classList.remove('hidden');
}

function showProfileSettings(user) {
  stopDeliveryStatusRefresh();
  document.querySelector('#shipment-workspace').classList.add('hidden');
  document.querySelector('#employees-panel').classList.add('hidden');
  document.querySelector('#tracking-panel').classList.add('hidden');
  document.querySelector('#delivery-status-panel')?.classList.add('hidden');
  document.querySelector('#customers-panel')?.classList.add('hidden');
  document.querySelector('#administrators-panel')?.classList.add('hidden');
  document.querySelector('#settings-panel').classList.remove('hidden');
  fillProfileSettings(user);
}

function initializeBusinessSettingsPanel() {
  const panel = document.querySelector('#settings-panel');
  panel.className = 'hidden';
  panel.innerHTML = `<form id="profile-settings-form" class="business-settings-form">
    <header class="settings-heading"><div><h2>Business Settings</h2><p>Manage the business identity used across the application and on invoices.</p></div></header>
    <input name="username" type="hidden"><input name="fullName" type="hidden"><input name="businessLogo" type="hidden">
    <div class="settings-grid">
      <section class="card settings-card logo-settings-card"><h3><span>1</span> Business Logo</h3><div class="logo-settings-content"><div id="business-logo-preview" class="business-logo-preview" aria-label="Business logo preview"><span>MCS</span></div><div class="logo-settings-actions"><input id="business-logo-file" type="file" accept="image/png,image/jpeg" hidden><button id="upload-business-logo" type="button">Upload Logo</button><button id="remove-business-logo" type="button" class="secondary">Remove</button><small>PNG or JPG · Transparent background recommended · Maximum 2 MB</small></div></div><p class="settings-note">ⓘ Your logo will be available for invoices, receipts, reports, login and navigation.</p></section>
      <section class="card settings-card"><h3><span>2</span> Business Identity</h3><div class="settings-fields"><label>Business Name<input name="businessName" required></label><label>Tagline<input name="businessTagline"></label><label>Registration Number<input name="registrationNumber"></label><label>Tax / VAT Number<input name="vatNumber"></label></div></section>
      <section class="card settings-card"><h3><span>3</span> Contact Details</h3><div class="settings-fields"><label>German Phone<input name="phone" type="tel"></label><label>Sri Lankan Phone<input name="phoneSriLanka" type="tel"></label><label>Email<input name="email" type="email"></label><label>Website<input name="website" type="url" placeholder="https://"></label><label>German Address<input name="businessAddress"></label><label>Sri Lankan Address<input name="sriLankanAddress"></label></div></section>
      <section class="card settings-card"><h3><span>4</span> Invoice &amp; Payment Defaults</h3><div class="settings-fields settings-payment-fields"><label>Default Currency<select name="defaultCurrency"><option value="EUR">EUR — Euro</option></select></label><label>Invoice Prefix<input name="invoicePrefix" maxlength="10"></label><label>Default Payment Terms<select name="paymentTermsDays"><option value="0">Due on receipt</option><option value="7">7 days</option><option value="14">14 days</option><option value="30">30 days</option><option value="60">60 days</option></select></label><label>Invoice Accent Colour<span class="color-field"><input name="invoiceAccentColor" type="color" value="#0d2b45"><output id="invoice-accent-value">#0D2B45</output></span></label><label>Bank Name<input name="bankName"></label><label>Account Holder<input name="accountHolder"></label><label>IBAN<input name="iban"></label><label>BIC / SWIFT<input name="bic"></label></div></section>
    </div><footer class="settings-footer"><button type="button" id="cancel-business-settings" class="secondary">Cancel</button><button type="submit">Save Business Settings</button></footer>
  </form><form id="change-password-form" class="card settings-card password-settings-card"><h3><span>5</span> Administrator Password</h3><p class="password-settings-intro">Changing the password signs out every active administrator session.</p><div class="settings-fields password-settings-fields"><label>Current Password<input name="currentPassword" type="password" autocomplete="current-password" required></label><label>New Password<input name="newPassword" type="password" autocomplete="new-password" minlength="8" required></label><label>Confirm New Password<input name="confirmPassword" type="password" autocomplete="new-password" minlength="8" required></label></div><footer class="settings-footer"><button type="submit">Change Password</button></footer></form>`;
}

function configureBusinessLogoUpload() {
  const form = document.querySelector('#profile-settings-form');
  const fileInput = document.querySelector('#business-logo-file');
  document.querySelector('#upload-business-logo').onclick = () => fileInput.click();
  document.querySelector('#remove-business-logo').onclick = () => {
    form.elements.businessLogo.value = '';
    renderBusinessLogo('');
    fileInput.value = '';
  };
  fileInput.onchange = () => {
    const file = fileInput.files[0];
    if (!file) return;
    if (!['image/png', 'image/jpeg'].includes(file.type)) return showToast('Choose a PNG or JPG logo.', 'error');
    if (file.size > 2 * 1024 * 1024) return showToast('Logo must be no larger than 2 MB.', 'error');
    const reader = new FileReader();
    reader.onload = () => {
      form.elements.businessLogo.value = reader.result;
      renderBusinessLogo(reader.result);
    };
    reader.readAsDataURL(file);
  };
  form.elements.invoiceAccentColor.addEventListener('input', event => {
    document.querySelector('#invoice-accent-value').textContent = event.target.value.toUpperCase();
  });
}

function renderBusinessLogo(source) {
  const preview = document.querySelector('#business-logo-preview');
  preview.innerHTML = source ? `<img src="${source}" alt="Business logo">` : '<span>MCS</span>';
}

async function showCustomerDirectory() {
  stopDeliveryStatusRefresh();
  document.querySelector('#shipment-workspace').classList.add('hidden');
  document.querySelector('#settings-panel').classList.add('hidden');
  document.querySelector('#employees-panel').classList.add('hidden');
  document.querySelector('#tracking-panel').classList.add('hidden');
  document.querySelector('#delivery-status-panel')?.classList.add('hidden');
  document.querySelector('#administrators-panel')?.classList.add('hidden');
  const panel = document.querySelector('#customers-panel');
  panel.classList.remove('hidden');
  if (!document.querySelector('#customer-directory-styles')) document.head.insertAdjacentHTML('beforeend', '<style id="customer-directory-styles">.customer-directory-heading{display:flex;align-items:end;justify-content:space-between;gap:1rem;margin-bottom:1rem}.customer-directory-heading h2{margin:0}.customer-directory-heading p{margin:.35rem 0 0;color:#687086}.customer-directory-count{white-space:nowrap;color:#687086}.customer-directory-search{margin-bottom:1rem}.customer-directory-search input{width:100%}.customer-directory-table-wrap{overflow-x:auto}.customer-directory-table{margin:0}.customer-directory-table th:first-child,.customer-directory-table td:first-child{font-weight:800;white-space:nowrap}.customer-directory-empty{padding:2rem!important;color:#687086;text-align:center!important}@media(max-width:650px){.customer-directory-heading{align-items:start;flex-direction:column}}</style>');
  panel.innerHTML = '<header class="customer-directory-heading"><div><h2>Customers</h2><p>Find permanent customer references and contact details.</p></div><strong class="customer-directory-count">Loading…</strong></header><section class="card"><label class="customer-directory-search">Search customers<input type="search" placeholder="Name, reference, phone or customer ID" autocomplete="off" autofocus></label><div class="customer-directory-table-wrap"><table class="table customer-directory-table"><thead><tr><th>Reference</th><th>Customer name</th><th>German phone</th><th>Sri Lankan phone</th></tr></thead><tbody><tr><td colspan="4" class="customer-directory-empty">Loading customers…</td></tr></tbody></table></div></section>';
  const input = panel.querySelector('input');
  const body = panel.querySelector('tbody');
  const count = panel.querySelector('.customer-directory-count');
  let requestId = 0;
  const load = async () => {
    const id = ++requestId;
    try {
      const customers = await api(`/api/customers?search=${encodeURIComponent(input.value.trim())}`);
      if (id !== requestId) return;
      count.textContent = `${customers.length} ${customers.length === 1 ? 'customer' : 'customers'}`;
      body.innerHTML = customers.length ? customers.map(customer => `<tr><td>${escapeHtml(customer.customer_ref)}</td><td>${escapeHtml(customer.customer_name)}</td><td>${escapeHtml(customer.phone_de || '—')}</td><td>${escapeHtml(customer.phone_lk || '—')}</td></tr>`).join('') : '<tr><td colspan="4" class="customer-directory-empty">No matching customers found.</td></tr>';
    } catch (error) { message(panel, error.message); }
  };
  let timer;
  input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(load, 200); });
  await load();
}

async function showSystemHealth() {
  stopDeliveryStatusRefresh();
  document.querySelector('#shipment-workspace').classList.add('hidden');
  document.querySelector('#settings-panel').classList.add('hidden');
  document.querySelector('#employees-panel').classList.add('hidden');
  document.querySelector('#tracking-panel').classList.add('hidden');
  document.querySelector('#delivery-status-panel')?.classList.add('hidden');
  document.querySelector('#customers-panel')?.classList.add('hidden');
  document.querySelector('#administrators-panel')?.classList.add('hidden');
  const panel = document.querySelector('#system-health-panel');
  panel.classList.remove('hidden');
  if (!document.querySelector('#system-health-styles')) document.head.insertAdjacentHTML('beforeend', '<style id="system-health-styles">.health-heading{display:flex;align-items:center;justify-content:space-between;gap:1rem;margin-bottom:1.25rem}.health-heading h2{margin:0}.health-heading p{margin:.35rem 0 0;color:#697386}.health-summary,.health-records{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:1rem}.health-metric{padding:1.15rem}.health-metric span,.health-metric strong,.health-metric small{display:block}.health-metric span{color:#697386;font-size:.78rem;font-weight:750;text-transform:uppercase}.health-metric strong{margin:.4rem 0;font-size:1.35rem}.health-metric small{color:#697386}.health-status{color:#087443}.health-section{margin-top:1.25rem}.health-section h3{margin:0 0 .75rem}.health-records{grid-template-columns:repeat(5,minmax(0,1fr))}.health-record{padding:.85rem;text-align:center}.health-record span,.health-record strong{display:block}.health-record span{color:#697386;font-size:.76rem}.health-record strong{margin-top:.25rem;font-size:1.2rem}.health-errors{margin:0;padding:0;list-style:none}.health-errors li{display:flex;justify-content:space-between;gap:1rem;padding:.7rem 0;border-bottom:1px solid #e3e7ed}.health-errors li:last-child{border-bottom:0}.health-empty{color:#697386}@media(max-width:850px){.health-summary{grid-template-columns:1fr 1fr}.health-records{grid-template-columns:repeat(3,1fr)}}@media(max-width:560px){.health-heading{align-items:stretch;flex-direction:column}.health-summary{grid-template-columns:1fr}.health-records{grid-template-columns:1fr 1fr}}</style>');
  panel.innerHTML = '<header class="health-heading"><div><h2>System Health</h2><p>Read-only application and database usage information.</p></div><button type="button" id="refresh-system-health" class="secondary">Refresh</button></header><div id="system-health-content"><section class="card"><p>Checking system health…</p></section></div>';
  const content = panel.querySelector('#system-health-content');
  const formatBytes = value => {
    const bytes = Number(value || 0);
    if (!bytes) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const unit = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
    return `${(bytes / (1024 ** unit)).toFixed(unit ? 2 : 0)} ${units[unit]}`;
  };
  const load = async () => {
    content.innerHTML = '<section class="card"><p>Checking system health…</p></section>';
    try {
      const health = await api('/api/system-health');
      const recordLabels = { users:'All users', administrators:'Administrators', employees:'Employees', shipments:'Shipments', customers:'Customers', consignments:'Consignments', items:'Box items', invoices:'Invoices', payments:'Payments' };
      const errors = health.recent_errors.length ? health.recent_errors.map(error => `<li><span><strong>${escapeHtml(error.type)}</strong> · ${escapeHtml(error.method)} ${escapeHtml(error.path)}</span><time>${new Date(error.occurred_at).toLocaleString()}</time></li>`).join('') : '<li class="health-empty">No recent server errors recorded since the API started.</li>';
      content.innerHTML = `<section class="health-summary"><article class="card health-metric"><span>Application</span><strong class="health-status">${escapeHtml(health.application.status)}</strong><small>Uptime ${Math.floor(health.application.uptime_seconds / 60)} minutes</small></article><article class="card health-metric"><span>Database</span><strong class="health-status">${escapeHtml(health.database.status)}</strong><small>${health.database.collections} collections · ${health.response_time_ms} ms check</small></article><article class="card health-metric"><span>Database usage</span><strong>${formatBytes(health.database.total_used_bytes)}</strong><small>${health.database.storage_limit_bytes ? `${health.database.usage_percent}% of ${formatBytes(health.database.storage_limit_bytes)}` : 'Atlas storage limit unavailable'}</small></article></section><section class="health-section"><h3>Storage details</h3><div class="health-summary"><article class="card health-metric"><span>Data size</span><strong>${formatBytes(health.database.data_size_bytes)}</strong><small>Logical document data</small></article><article class="card health-metric"><span>Allocated storage</span><strong>${formatBytes(health.database.storage_size_bytes)}</strong><small>Database storage files</small></article><article class="card health-metric"><span>Index size</span><strong>${formatBytes(health.database.index_size_bytes)}</strong><small>Database indexes</small></article></div></section><section class="health-section"><h3>Record counts</h3><div class="health-records">${Object.entries(health.records).map(([key, value]) => `<article class="card health-record"><span>${recordLabels[key] || escapeHtml(key)}</span><strong>${Number(value).toLocaleString()}</strong></article>`).join('')}</div></section><section class="card health-section"><h3>Recent server errors</h3><ul class="health-errors">${errors}</ul></section><p class="hint">Last checked ${new Date(health.checked_at).toLocaleString()}. Database credentials and connection details are never displayed.</p>`;
    } catch (error) { content.innerHTML = `<section class="card"><p class="error">${escapeHtml(error.message)}</p></section>`; }
  };
  panel.querySelector('#refresh-system-health').onclick = load;
  await load();
}

async function showAdministratorManagement() {
  stopDeliveryStatusRefresh();
  document.querySelector('#shipment-workspace').classList.add('hidden');
  document.querySelector('#settings-panel').classList.add('hidden');
  document.querySelector('#employees-panel').classList.add('hidden');
  document.querySelector('#tracking-panel').classList.add('hidden');
  document.querySelector('#delivery-status-panel')?.classList.add('hidden');
  document.querySelector('#customers-panel')?.classList.add('hidden');
  const panel = document.querySelector('#administrators-panel');
  panel.classList.remove('hidden');
  if (!document.querySelector('#administrator-management-styles')) document.head.insertAdjacentHTML('beforeend', '<style id="administrator-management-styles">#administrators-panel{padding:clamp(1.25rem,2.5vw,2rem)}.administrator-heading{margin-bottom:1.25rem}.administrator-heading h2{margin:0}.administrator-heading p{margin:.4rem 0 0;color:#697386}.administrator-create-form{display:grid;grid-template-columns:1fr 1fr 1fr auto;align-items:end;margin-bottom:1.25rem}.administrator-list{display:grid;gap:.75rem}.administrator-card{display:flex;align-items:center;justify-content:space-between;gap:1rem}.administrator-card p{margin:.3rem 0 0;color:#697386}.administrator-card-actions{display:flex;gap:.5rem}.administrator-edit-grid{display:grid;grid-template-columns:1fr 1fr;gap:.85rem}@media(max-width:850px){.administrator-create-form{grid-template-columns:1fr 1fr}.administrator-create-form button{width:100%}}@media(max-width:560px){.administrator-create-form,.administrator-edit-grid{grid-template-columns:1fr}.administrator-card{align-items:stretch;flex-direction:column}.administrator-card-actions button{width:100%}}</style>');
  panel.innerHTML = '<header class="administrator-heading"><h2>Administrators</h2><p>Create and manage administrator accounts. Only the System Owner can access this page.</p></header><form class="card administrator-create-form"><label>Full name<input name="fullName" required></label><label>Username<input name="username" required autocomplete="off"></label><label>Temporary password<input name="password" type="password" minlength="12" required autocomplete="new-password"></label><button>Create Administrator</button></form><div class="administrator-list"></div>';
  const list = panel.querySelector('.administrator-list');
  const render = async () => {
    const administrators = await api('/api/administrators');
    list.innerHTML = administrators.length ? administrators.map(administrator => `<article class="card administrator-card"><div><strong>${escapeHtml(administrator.full_name)}</strong><p>${escapeHtml(administrator.username)} · ${administrator.enabled ? 'Account enabled' : 'Account disabled'}</p></div><div class="administrator-card-actions"><button type="button" class="secondary" data-edit-administrator="${administrator.id}">Edit</button></div></article>`).join('') : '<p>No administrator accounts yet.</p>';
    list.querySelectorAll('[data-edit-administrator]').forEach(button => button.onclick = () => showEditAdministratorDialog(administrators.find(administrator => administrator.id === button.dataset.editAdministrator), render));
  };
  panel.querySelector('form').onsubmit = async event => {
    event.preventDefault();
    try {
      await api('/api/administrators', { method: 'POST', body: JSON.stringify(Object.fromEntries(new FormData(event.currentTarget))) });
      event.currentTarget.reset();
      await render();
      showToast('Administrator account created.');
    } catch (error) { message(event.currentTarget, error.message); }
  };
  await render();
}

function showEditAdministratorDialog(administrator, onSaved) {
  const dialog = document.createElement('dialog');
  dialog.className = 'confirm-dialog employee-edit-dialog';
  dialog.innerHTML = `<form><h2>Edit administrator</h2><p>Update ${escapeHtml(administrator.full_name)} or assign a new temporary password.</p><div class="administrator-edit-grid"><label>Full name<input name="fullName" value="${escapeHtml(administrator.full_name)}" required></label><label>Username<input name="username" value="${escapeHtml(administrator.username)}" required></label><label>Account status<select name="enabled"><option value="true" ${administrator.enabled ? 'selected' : ''}>Enabled</option><option value="false" ${administrator.enabled ? '' : 'selected'}>Disabled</option></select></label><label>New password<input name="password" type="password" minlength="12" autocomplete="new-password" placeholder="Leave blank to keep current"></label></div><div class="confirm-dialog-actions"><button type="button" class="secondary" data-cancel>Cancel</button><button>Save changes</button></div></form>`;
  document.body.append(dialog);
  dialog.querySelector('[data-cancel]').onclick = () => dialog.close();
  dialog.addEventListener('close', () => dialog.remove());
  dialog.querySelector('form').onsubmit = async event => {
    event.preventDefault();
    try {
      await api(`/api/administrators/${administrator.id}`, { method: 'PUT', body: JSON.stringify(Object.fromEntries(new FormData(event.currentTarget))) });
      dialog.close();
      await onSaved();
      showToast('Administrator account updated.');
    } catch (error) { message(event.currentTarget, error.message); }
  };
  dialog.showModal();
}

async function showEmployeeManagement() {
  stopDeliveryStatusRefresh();
  document.querySelector('#customers-panel')?.classList.add('hidden');
  document.querySelector('#administrators-panel')?.classList.add('hidden');
  document.querySelector('#shipment-workspace').classList.add('hidden'); document.querySelector('#settings-panel').classList.add('hidden'); document.querySelector('#tracking-panel').classList.add('hidden'); document.querySelector('#delivery-status-panel')?.classList.add('hidden');
  const panel = document.querySelector('#employees-panel'); panel.classList.remove('hidden');
  if (!document.querySelector('#employee-management-styles')) document.head.insertAdjacentHTML('beforeend', '<style id="employee-management-styles">.employee-card{display:flex;align-items:center;justify-content:space-between;gap:1rem}.employee-card p{margin:.35rem 0 0}.employee-actions{display:flex;gap:.5rem}.status-dot{display:inline-block;width:.65rem;height:.65rem;border-radius:50%;margin-right:.45rem;background:#aab1bd}.status-dot.enabled{background:#18a957;box-shadow:0 0 0 3px #18a95722}.employee-edit-dialog{width:min(540px,calc(100% - 2rem))}.employee-edit-grid{display:grid;grid-template-columns:1fr 1fr;gap:.85rem}.employee-edit-grid .wide{grid-column:1/-1}@media(max-width:600px){.employee-card{align-items:stretch;flex-direction:column}.employee-actions{display:grid;grid-template-columns:1fr 1fr}.employee-edit-grid{grid-template-columns:1fr}.employee-edit-grid .wide{grid-column:auto}}</style>');
  const list = panel.querySelector('#employee-list');
  const render = async () => {
    const employees = await api('/api/employees');
    list.innerHTML = employees.length ? employees.map(employee => `<article class="card employee-card"><div><strong><span class="status-dot ${employee.enabled ? 'enabled' : ''}" title="${employee.enabled ? 'Account enabled' : 'Account disabled'}"></span>${escapeHtml(employee.full_name)}</strong><p>${escapeHtml(employee.username)} · ${employee.enabled ? 'Account enabled' : 'Account disabled'}</p></div><div class="employee-actions"><button class="secondary" data-edit-employee="${employee.id}">Edit</button><button class="secondary" data-remove-employee="${employee.id}">Remove</button></div></article>`).join('') : '<p>No employee accounts yet.</p>';
    list.querySelectorAll('[data-edit-employee]').forEach(button => button.onclick = () => showEditEmployeeDialog(employees.find(employee => employee.id === button.dataset.editEmployee), render));
    list.querySelectorAll('[data-remove-employee]').forEach(button => button.onclick = async () => { if (!confirm('Remove this employee account?')) return; try { await api(`/api/employees/${button.dataset.removeEmployee}`, { method: 'DELETE' }); await render(); } catch (error) { message(panel, error.message); } });
  };
  panel.querySelector('#employee-form').onsubmit = async event => { event.preventDefault(); try { await api('/api/employees', { method: 'POST', body: JSON.stringify(Object.fromEntries(new FormData(event.currentTarget))) }); event.currentTarget.reset(); await render(); } catch (error) { message(event.currentTarget, error.message); } };
  await render();
}

function showEditEmployeeDialog(employee, onSaved) {
  const dialog = document.createElement('dialog');
  dialog.className = 'confirm-dialog employee-edit-dialog';
  dialog.innerHTML = `<form><h2>Edit employee</h2><p>Update account details or set a new password for ${escapeHtml(employee.full_name)}.</p><div class="employee-edit-grid"><label>Employee name<input name="fullName" value="${escapeHtml(employee.full_name)}" required></label><label>Username<input name="username" value="${escapeHtml(employee.username)}" required></label><label>Account status<select name="enabled"><option value="true" ${employee.enabled ? 'selected' : ''}>Enabled</option><option value="false" ${employee.enabled ? '' : 'selected'}>Disabled</option></select></label><label>New password<input name="password" type="password" minlength="8" autocomplete="new-password" placeholder="Leave blank to keep current"></label></div><div class="confirm-dialog-actions"><button type="button" class="secondary" data-cancel>Cancel</button><button>Save changes</button></div></form>`;
  document.body.append(dialog);
  dialog.querySelector('[data-cancel]').onclick = () => dialog.close();
  dialog.addEventListener('close', () => dialog.remove());
  dialog.querySelector('form').onsubmit = async event => {
    event.preventDefault();
    try {
      await api(`/api/employees/${employee.id}`, { method: 'PUT', body: JSON.stringify(Object.fromEntries(new FormData(event.currentTarget))) });
      dialog.close(); await onSaved(); showToast('Employee account updated.');
    } catch (error) { message(event.currentTarget, error.message); }
  };
  dialog.showModal();
}

async function showShipmentTracking() {
  stopDeliveryStatusRefresh();
  document.querySelector('#customers-panel')?.classList.add('hidden');
  document.querySelector('#administrators-panel')?.classList.add('hidden');
  document.querySelector('#shipment-workspace').classList.add('hidden');
  document.querySelector('#employees-panel').classList.add('hidden');
  document.querySelector('#settings-panel').classList.add('hidden');
  document.querySelector('#delivery-status-panel')?.classList.add('hidden');
  const panel = document.querySelector('#tracking-panel');
  panel.classList.remove('hidden');
  const form = panel.querySelector('#tracking-search-form');
  const carrierSelect = form.elements.carrier;
  const customFields = form.querySelector('.custom-carrier-fields');
  const toggleCustomCarrier = () => {
    const custom = carrierSelect.value === 'OTHER';
    customFields.classList.toggle('hidden', !custom);
    form.elements.customCarrier.required = custom;
    form.elements.trackingUrl.required = custom;
  };
  carrierSelect.onchange = toggleCustomCarrier;
  toggleCustomCarrier();
  form.onsubmit = async event => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(form));
    const submit = form.querySelector('button');
    submit.disabled = true;
    submit.textContent = 'Saving…';
    try {
      const record = await api('/api/shipment-tracking', { method: 'POST', body: JSON.stringify(data) });
      form.reset();
      toggleCustomCarrier();
      await loadTrackingRecords(record.id);
      if (record.provider === 'mock') showToast('Mock tracking subscription created. Automatic events are ready to review.');
      else await openOfficialTracking(record);
    } catch (error) { message(form, error.message); }
    finally { submit.disabled = false; submit.textContent = 'Track shipment'; }
  };
  await loadTrackingRecords();
  window.clearInterval(trackingStatusRefreshTimer);
  trackingStatusRefreshTimer = window.setInterval(() => {
    if (!panel.classList.contains('hidden') && document.visibilityState === 'visible') loadTrackingRecords(document.querySelector('#tracking-summary')?.dataset.trackingId).catch(() => {});
  }, 60_000);
}

async function loadTrackingRecords(selectedId) {
  trackingRecords = await api('/api/shipment-tracking');
  renderTrackingSummary(trackingRecords.find(record => record.id === selectedId) || trackingRecords[0]);
  renderTrackingList();
}

function trackingStatusLabel(status) {
  return ({ NOT_UPDATED: 'Not updated', IN_TRANSIT: 'In transit', DELAYED: 'Delayed', ARRIVING_SOON: 'Arriving soon', DELIVERED: 'Delivered' })[status] || status;
}

function renderTrackingTimeline(record) {
  const events = record.events || [];
  const date = value => new Intl.DateTimeFormat(undefined, { year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(value));
  const time = value => new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', hour12: false, hourCycle: 'h23' }).format(new Date(value));
  const rows = events.map(event => `<tr class="${event.is_estimated ? 'planned' : 'confirmed'}"><td class="journey-line-cell"><span aria-hidden="true"></span></td><td><strong>${escapeHtml(event.description)}</strong><small>${event.is_estimated ? 'Planned' : 'Confirmed'}</small></td><td>${escapeHtml(event.location)}</td><td>${escapeHtml(date(event.event_time))}</td><td>${escapeHtml(time(event.event_time))}</td><td>${escapeHtml(event.vessel || event.transport_mode || '—')}</td><td>${escapeHtml(event.voyage || '—')}</td></tr>`).join('');
  return `<details class="card tracking-journey"><summary><span><strong>Container journey</strong><small>${events.length ? `${events.filter(event => !event.is_estimated).length} confirmed · ${events.filter(event => event.is_estimated).length} planned` : 'No journey entered yet'}</small></span><span class="journey-chevron" aria-hidden="true">⌄</span></summary><div class="tracking-journey-content">${events.length ? `<div class="tracking-journey-table-wrap"><table class="tracking-journey-table"><thead><tr><th></th><th>Event</th><th>Location</th><th>Date</th><th>Time</th><th>Transport</th><th>Voyage No.</th></tr></thead><tbody>${rows}</tbody></table></div>` : '<div class="tracking-journey-empty"><p>No journey events have been entered. Add the confirmed and planned milestones from the official carrier website.</p></div>'}<div class="tracking-journey-footer"><p>Solid green = confirmed · Broken gray = planned</p><button data-edit-journey="${record.id}">${events.length ? 'Update journey' : 'Create journey'}</button></div></div></details>`;
}

function renderTrackingSummary(record) {
  const summary = document.querySelector('#tracking-summary');
  summary.dataset.trackingId = record?.id || '';
  const counts = status => trackingRecords.filter(item => item.status === status).length;
  const stats = `<div class="tracking-stats"><article><span class="tracking-stat-icon in-transit">↗</span><div><small>In transit</small><strong>${counts('IN_TRANSIT')}</strong></div></article><article><span class="tracking-stat-icon delayed">!</span><div><small>Delayed</small><strong>${counts('DELAYED')}</strong></div></article><article><span class="tracking-stat-icon arriving">⌁</span><div><small>Arriving soon</small><strong>${counts('ARRIVING_SOON')}</strong></div></article><article><span class="tracking-stat-icon delivered">✓</span><div><small>Delivered</small><strong>${counts('DELIVERED')}</strong></div></article></div>`;
  if (!record) {
    summary.innerHTML = `${stats}<section class="card tracking-empty"><div class="tracking-empty-icon">⌖</div><h3>No containers tracked yet</h3><p>Enter a container number and carrier above to begin. You can then record updates from the carrier's official tracking page.</p></section>`;
    return;
  }
  const updated = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(record.updated_at));
  const eta = record.eta ? new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(record.eta)) : 'Not set';
  const provider = record.provider || 'manual';
  const syncLabel = provider === 'manual' ? 'Manual journey tracking' : provider === 'mock' ? 'Demo journey data' : `${provider} automatic tracking`;
  const syncNote = provider === 'manual' ? 'Check the official carrier page, then update confirmed and planned journey events below.' : provider === 'mock' ? 'Simulated events are retained only as a provider-integration demonstration.' : `Last provider sync ${record.last_synced_at ? new Date(record.last_synced_at).toLocaleString() : 'pending'}.`;
  summary.innerHTML = `${stats}<section class="card tracking-feature"><div class="tracking-feature-main"><div class="tracking-title"><h3>${escapeHtml(record.container_number)}</h3><span class="tracking-badge status-${record.status.toLowerCase()}">${escapeHtml(trackingStatusLabel(record.status))}</span></div><h4>${escapeHtml(record.origin || 'Origin not set')} <span>→</span> ${escapeHtml(record.destination || 'Destination not set')}</h4><p class="tracking-latest">⌖ ${escapeHtml(record.latest_status || 'Not updated')}</p><div class="tracking-meta"><div><small>Carrier</small><strong>${escapeHtml(record.carrier)}</strong></div><div><small>Vessel</small><strong>${escapeHtml(record.vessel || 'Not set')}</strong></div><div><small>Updated</small><strong>${escapeHtml(updated)}</strong></div><div><small>ETA</small><strong>${escapeHtml(eta)}</strong></div></div><div class="tracking-feature-actions"><button data-edit-journey="${record.id}">${record.events?.length ? 'Update journey' : 'Create journey'}</button><button class="secondary" data-open-carrier="${record.id}">Open carrier tracking ↗</button></div></div><div class="tracking-route"><div class="route-line"><span></span><i></i><span></span></div><div class="route-labels"><strong>${escapeHtml(record.origin || 'Origin')}</strong><strong>${escapeHtml(record.destination || 'Destination')}</strong></div><p>${escapeHtml(syncLabel)}</p><small>${escapeHtml(syncNote)}</small></div></section>${renderTrackingTimeline(record)}`;
  bindTrackingActions(summary);
}

function renderTrackingList() {
  const list = document.querySelector('#tracking-list');
  if (!trackingRecords.length) { list.innerHTML = '<p class="tracking-list-empty">No tracked shipments yet.</p>'; return; }
  const date = value => value ? new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(value)) : '—';
  list.innerHTML = `<div class="tracking-table-wrap"><table class="table tracking-table"><thead><tr><th>Container</th><th>Carrier</th><th>Route</th><th>Latest status</th><th>ETA</th><th>Action</th></tr></thead><tbody>${trackingRecords.map(record => `<tr><td><strong>${escapeHtml(record.container_number)}</strong></td><td>${escapeHtml(record.carrier)}</td><td>${escapeHtml(record.origin || '—')} → ${escapeHtml(record.destination || '—')}</td><td><span class="tracking-badge status-${record.status.toLowerCase()}">${escapeHtml(trackingStatusLabel(record.status))}</span><small>${escapeHtml(record.latest_status)}</small></td><td>${escapeHtml(date(record.eta))}</td><td><div class="tracking-row-actions"><button class="secondary" data-view-tracking="${record.id}">View status</button><button class="tracking-menu-button" data-edit-journey="${record.id}" aria-label="Update ${escapeHtml(record.container_number)} journey">✎</button><button class="tracking-remove-button" data-remove-tracking="${record.id}" aria-label="Remove ${escapeHtml(record.container_number)}">×</button></div></td></tr>`).join('')}</tbody></table></div>`;
  bindTrackingActions(list);
}

function bindTrackingActions(node) {
  node.querySelectorAll('[data-view-tracking]').forEach(button => button.onclick = () => renderTrackingSummary(trackingRecords.find(record => record.id === button.dataset.viewTracking)));
  node.querySelectorAll('[data-edit-journey]').forEach(button => button.onclick = () => showJourneyEditor(trackingRecords.find(record => record.id === button.dataset.editJourney)));
  node.querySelectorAll('[data-update-tracking]').forEach(button => button.onclick = () => showTrackingUpdateDialog(trackingRecords.find(record => record.id === button.dataset.updateTracking)));
  node.querySelectorAll('[data-open-carrier]').forEach(button => button.onclick = () => openOfficialTracking(trackingRecords.find(record => record.id === button.dataset.openCarrier)));
  node.querySelectorAll('[data-subscribe-tracking]').forEach(button => button.onclick = async () => {
    button.disabled = true;
    button.textContent = 'Creating subscription…';
    try {
      const updated = await api(`/api/shipment-tracking/${button.dataset.subscribeTracking}/subscribe`, { method: 'POST' });
      await loadTrackingRecords(updated.id);
      showToast('Demo automation enabled. Existing tracking record preserved.');
    } catch (error) {
      button.disabled = false;
      button.textContent = 'Enable demo automation';
      showToast(error.message, 'error');
    }
  });
  node.querySelectorAll('[data-simulate-tracking]').forEach(button => button.onclick = async () => {
    button.disabled = true;
    button.textContent = 'Receiving update…';
    try {
      const updated = await api(`/api/shipment-tracking/${button.dataset.simulateTracking}/simulate`, { method: 'POST' });
      await loadTrackingRecords(updated.id);
      showToast('Mock provider delivered the next webhook event.');
    } catch (error) { showToast(error.message, 'error'); }
  });
  node.querySelectorAll('[data-remove-tracking]').forEach(button => button.onclick = async () => {
    const record = trackingRecords.find(item => item.id === button.dataset.removeTracking);
    if (!confirm(`Stop tracking ${record.container_number}?`)) return;
    try { await api(`/api/shipment-tracking/${record.id}`, { method: 'DELETE' }); await loadTrackingRecords(); showToast('Tracking record removed.'); }
    catch (error) { message(document.querySelector('#tracking-panel'), error.message); }
  });
}

async function openOfficialTracking(record) {
  const url = record.tracking_url || carrierTrackingUrls[record.carrier];
  if (!url) return showToast('Official tracking page is not configured for this carrier.', 'error');
  try { await navigator.clipboard.writeText(record.container_number); } catch {}
  window.open(url, '_blank', 'noopener');
  showToast(`Container ${record.container_number} copied. Paste it into the carrier tracking page.`);
}

function showJourneyEditor(record) {
  if (!record) return;
  const dialog = document.createElement('dialog');
  dialog.className = 'confirm-dialog journey-editor-dialog';
  dialog.innerHTML = `<form><header><div><h2>${record.events?.length ? 'Update' : 'Create'} container journey</h2><p>${escapeHtml(record.container_number)} · Copy confirmed and planned milestones from ${escapeHtml(record.carrier)}.</p></div><button type="button" class="secondary journey-editor-close" data-cancel aria-label="Close">×</button></header><div class="journey-editor-note">Confirmed events use a solid green line. Planned events use a broken gray line until you confirm them.</div><div class="journey-editor-table-wrap"><table class="journey-editor-table"><thead><tr><th>Event type</th><th>Event name</th><th>Location</th><th>Date</th><th>Time</th><th>Transport / vessel</th><th>Voyage</th><th>State</th><th></th></tr></thead><tbody></tbody></table></div><button type="button" class="secondary journey-add-row">+ Add event</button><div class="confirm-dialog-actions"><button type="button" class="secondary" data-cancel>Cancel</button><button type="submit">Save journey</button></div></form>`;
  document.body.append(dialog);
  const form = dialog.querySelector('form');
  const body = dialog.querySelector('tbody');
  const eventTypes = [
    ['GATE_OUT', 'Gated out'], ['GATE_IN', 'Gated in'], ['LOAD', 'Loaded'],
    ['DEPARTURE', 'Vessel departed'], ['ARRIVAL', 'Vessel arrived'],
    ['DISCHARGE', 'Discharged'], ['TRANSSHIPMENT', 'Transshipment'],
    ['DELAY', 'Delayed'], ['DELIVERY', 'Delivered'], ['CUSTOM', 'Other event']
  ];
  const localParts = value => {
    if (!value) return { date: '', time: '' };
    const parsed = new Date(value);
    const pad = number => String(number).padStart(2, '0');
    return { date: `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())}`, time: `${pad(parsed.getHours())}:${pad(parsed.getMinutes())}` };
  };
  const addRow = (event = {}) => {
    const row = document.createElement('tr');
    const parts = localParts(event.event_time);
    row.dataset.providerEventId = event.provider_event_id || '';
    row.innerHTML = `<td><select data-event-code required>${eventTypes.map(([code, label]) => `<option value="${code}" ${event.event_code === code ? 'selected' : ''}>${label}</option>`).join('')}</select></td><td><input data-description required value="${escapeHtml(event.description || eventTypes[0][1])}" placeholder="Event name"></td><td><input data-location required value="${escapeHtml(event.location)}" placeholder="Hamburg"></td><td><input data-date type="date" required value="${parts.date}"></td><td><input data-time type="text" inputmode="numeric" required pattern="(?:[01]\\d|2[0-3]):[0-5]\\d" maxlength="5" value="${parts.time}" placeholder="HH:MM" aria-label="Time in 24-hour format"></td><td><input data-transport value="${escapeHtml(event.vessel || event.transport_mode)}" placeholder="Truck or vessel name"></td><td><input data-voyage value="${escapeHtml(event.voyage)}" placeholder="632E"></td><td><select data-state><option value="confirmed" ${event.is_estimated ? '' : 'selected'}>Confirmed</option><option value="planned" ${event.is_estimated ? 'selected' : ''}>Planned</option></select></td><td><div class="journey-row-actions"><button type="button" class="journey-move-up secondary" aria-label="Move event up" title="Move up">↑</button><button type="button" class="journey-move-down secondary" aria-label="Move event down" title="Move down">↓</button><button type="button" class="journey-remove-row secondary" aria-label="Remove event" title="Remove">×</button></div></td>`;
    const type = row.querySelector('[data-event-code]');
    let previousDefault = eventTypes.find(([code]) => code === type.value)?.[1] || '';
    type.onchange = () => {
      const description = row.querySelector('[data-description]');
      const nextDefault = eventTypes.find(([code]) => code === type.value)?.[1] || '';
      if (!description.value.trim() || description.value === previousDefault) description.value = nextDefault;
      previousDefault = nextDefault;
    };
    row.querySelector('.journey-remove-row').onclick = () => {
      if (body.rows.length === 1) return showToast('A journey needs at least one event.', 'error');
      row.remove();
    };
    row.querySelector('.journey-move-up').onclick = () => {
      const previous = row.previousElementSibling;
      if (previous) body.insertBefore(row, previous);
    };
    row.querySelector('.journey-move-down').onclick = () => {
      const next = row.nextElementSibling;
      if (next) body.insertBefore(next, row);
    };
    body.append(row);
  };
  (record.events?.length ? record.events : [{}]).forEach(addRow);
  dialog.querySelector('.journey-add-row').onclick = () => addRow({});
  dialog.querySelectorAll('[data-cancel]').forEach(button => button.onclick = () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());
  form.onsubmit = async event => {
    event.preventDefault();
    const submit = form.querySelector('[type="submit"]');
    const events = [...body.rows].map((row, index) => {
      const transport = row.querySelector('[data-transport]').value.trim();
      const eventTime = new Date(`${row.querySelector('[data-date]').value}T${row.querySelector('[data-time]').value}`).toISOString();
      return {
        providerEventId: row.dataset.providerEventId,
        sortOrder: index,
        eventCode: row.querySelector('[data-event-code]').value,
        description: row.querySelector('[data-description]').value,
        location: row.querySelector('[data-location]').value,
        eventTime,
        vessel: transport,
        voyage: row.querySelector('[data-voyage]').value,
        transportMode: /^truck$/i.test(transport) ? 'TRUCK' : transport ? 'VESSEL' : '',
        isEstimated: row.querySelector('[data-state]').value === 'planned'
      };
    });
    submit.disabled = true;
    submit.textContent = 'Saving journey…';
    try {
      const updated = await api(`/api/shipment-tracking/${record.id}/journey`, { method: 'PUT', body: JSON.stringify({ events }) });
      dialog.close();
      await loadTrackingRecords(updated.id);
      document.querySelector('.tracking-journey')?.setAttribute('open', '');
      showToast('Container journey saved. Summary updated from confirmed events.');
    } catch (error) {
      submit.disabled = false;
      submit.textContent = 'Save journey';
      message(form, error.message);
    }
  };
  dialog.showModal();
}

function showTrackingUpdateDialog(record) {
  if (!record) return;
  const dialog = document.createElement('dialog');
  dialog.className = 'confirm-dialog tracking-update-dialog';
  const eta = record.eta ? new Date(record.eta).toISOString().slice(0, 10) : '';
  dialog.innerHTML = `<form><h2>Update tracking status</h2><p>${escapeHtml(record.container_number)} · ${escapeHtml(record.carrier)}</p><div class="tracking-update-grid"><label>Status<select name="status" required>${['NOT_UPDATED', 'IN_TRANSIT', 'DELAYED', 'ARRIVING_SOON', 'DELIVERED'].map(status => `<option value="${status}" ${record.status === status ? 'selected' : ''}>${trackingStatusLabel(status)}</option>`).join('')}</select></label><label>ETA<input name="eta" type="date" value="${eta}"></label><label>Origin<input name="origin" value="${escapeHtml(record.origin)}" placeholder="Hamburg"></label><label>Destination<input name="destination" value="${escapeHtml(record.destination)}" placeholder="Colombo"></label><label>Vessel<input name="vessel" value="${escapeHtml(record.vessel)}" placeholder="Vessel name"></label><label class="wide">Latest status<input name="latestStatus" value="${escapeHtml(record.latest_status)}" placeholder="Vessel departed Hamburg"></label></div><div class="confirm-dialog-actions"><button type="button" class="secondary" data-cancel>Cancel</button><button>Save update</button></div></form>`;
  document.body.append(dialog);
  dialog.querySelector('[data-cancel]').onclick = () => dialog.close();
  dialog.addEventListener('close', () => dialog.remove());
  dialog.querySelector('form').onsubmit = async event => {
    event.preventDefault();
    try {
      const updated = await api(`/api/shipment-tracking/${record.id}`, { method: 'PUT', body: JSON.stringify(Object.fromEntries(new FormData(event.currentTarget))) });
      dialog.close(); await loadTrackingRecords(updated.id); showToast('Tracking status updated.');
    } catch (error) { message(event.currentTarget, error.message); }
  };
  dialog.showModal();
}

async function showDeliveryStatus() {
  document.querySelector('#customers-panel')?.classList.add('hidden');
  document.querySelector('#administrators-panel')?.classList.add('hidden');
  document.querySelector('#shipment-workspace').classList.add('hidden');
  document.querySelector('#employees-panel').classList.add('hidden');
  document.querySelector('#settings-panel').classList.add('hidden');
  document.querySelector('#tracking-panel').classList.add('hidden');
  const panel = document.querySelector('#delivery-status-panel');
  panel.classList.remove('hidden');
  const select = panel.querySelector('#delivery-status-shipment');
  const shipments = await api('/api/shipments');
  const previousSelection = select.value;
  select.innerHTML = `<option value="">Select shipment</option>${shipments.map(shipment => `<option value="${shipment.id}">${escapeHtml(shipment.name)} · ${escapeHtml(shipment.reference)}</option>`).join('')}`;
  select.value = shipments.some(shipment => shipment.id === previousSelection) ? previousSelection : (shipments[0]?.id || '');
  select.onchange = () => renderDeliveryStatusShipment(shipments.find(shipment => shipment.id === select.value));
  await renderDeliveryStatusShipment(shipments.find(shipment => shipment.id === select.value));
  stopDeliveryStatusRefresh();
  deliveryStatusRefreshTimer = window.setInterval(async () => {
    if (panel.classList.contains('hidden') || !select.value) return;
    const shipment = shipments.find(item => item.id === select.value);
    try { await renderDeliveryStatusShipment(shipment, true); } catch {}
  }, 15000);
}

function stopDeliveryStatusRefresh() {
  if (!deliveryStatusRefreshTimer) return;
  window.clearInterval(deliveryStatusRefreshTimer);
  deliveryStatusRefreshTimer = null;
}

async function renderDeliveryStatusShipment(shipment, silent = false) {
  const content = document.querySelector('#delivery-status-content');
  const activation = document.querySelector('#delivery-status-activation');
  if (!shipment) {
    activation.classList.add('hidden');
    content.innerHTML = '<section class="card delivery-status-empty"><h3>Select a shipment</h3><p>Choose a shipment above to view its customer delivery progress.</p></section>';
    return;
  }
  const sameShipment = content.dataset.shipmentId === shipment.id;
  const activeFilter = sameShipment ? (content.querySelector('[data-dashboard-delivery-filter].active')?.dataset.dashboardDeliveryFilter || 'ALL') : 'ALL';
  content.dataset.shipmentId = shipment.id;
  if (!silent) content.innerHTML = '<section class="card delivery-status-empty"><p>Loading delivery status…</p></section>';
  const customers = await api(`/api/shipments/${shipment.id}/consignments`);
  const delivered = customers.filter(customer => customer.delivery_status === 'DELIVERED').length;
  const remaining = customers.length - delivered;
  const percentage = customers.length ? Math.round(delivered / customers.length * 100) : 0;
  activation.textContent = shipment.status === 'ACTIVE' ? 'Active' : 'Not active';
  activation.classList.toggle('inactive', shipment.status !== 'ACTIVE');
  activation.classList.remove('hidden');
  content.innerHTML = `<div class="delivery-dashboard-stats"><article class="card"><span class="delivery-stat-icon customers">♟</span><div><small>Customers</small><strong>${customers.length}</strong></div></article><article class="card"><span class="delivery-stat-icon delivered">✓</span><div><small>Delivered</small><strong>${delivered}</strong></div></article><article class="card"><span class="delivery-stat-icon remaining">◷</span><div><small>Remaining</small><strong>${remaining}</strong></div></article><article class="card"><span class="delivery-progress-ring" style="--progress:${percentage}%"><strong>${percentage}%</strong></span><div><small>Progress</small><strong>${percentage}%</strong></div></article></div><section class="card delivery-dashboard-board"><div class="delivery-dashboard-heading"><div><h3>Customer deliveries</h3><p>${delivered} of ${customers.length} customers delivered</p></div><div class="delivery-dashboard-filters" role="group" aria-label="Filter delivery status"><button class="active" data-dashboard-delivery-filter="ALL">All ${customers.length}</button><button data-dashboard-delivery-filter="PENDING">Remaining ${remaining}</button><button data-dashboard-delivery-filter="DELIVERED">Delivered ${delivered}</button></div></div><div class="delivery-progress-track"><span style="width:${percentage}%"></span></div><div class="delivery-dashboard-list">${customers.map(customer => adminDeliveryStatusRow(customer)).join('') || '<p class="delivery-empty">No customers have been added to this shipment.</p>'}</div></section><p class="delivery-auto-note">ⓘ Updates appear automatically when employees mark deliveries complete.</p>`;
  content.querySelectorAll('[data-dashboard-delivery-filter]').forEach(button => button.onclick = () => {
    content.querySelectorAll('[data-dashboard-delivery-filter]').forEach(filter => filter.classList.toggle('active', filter === button));
    content.querySelectorAll('[data-dashboard-delivery-row]').forEach(row => row.classList.toggle('hidden', button.dataset.dashboardDeliveryFilter !== 'ALL' && row.dataset.status !== button.dataset.dashboardDeliveryFilter));
  });
  content.querySelector(`[data-dashboard-delivery-filter="${activeFilter}"]`)?.click();
  content.querySelectorAll('[data-delivery-details]').forEach(button => button.onclick = () => showAdminDeliveryDetails(button.dataset.deliveryDetails));
  content.querySelectorAll('[data-reopen-dashboard-delivery]').forEach(button => {
    const customer = customers.find(item => item.id === button.dataset.reopenDashboardDelivery);
    button.onclick = () => reopenDelivery(customer, () => renderDeliveryStatusShipment(shipment));
  });
}

function adminDeliveryStatusRow(customer) {
  const delivered = customer.delivery_status === 'DELIVERED';
  return `<article class="delivery-dashboard-row ${delivered ? 'delivered' : ''}" data-dashboard-delivery-row data-status="${customer.delivery_status}"><span class="delivery-check" aria-hidden="true">${delivered ? '✓' : ''}</span><div class="delivery-dashboard-customer"><small>${escapeHtml(customer.customer_ref)}</small><strong>${escapeHtml(customer.customer_name)}</strong></div><span class="delivery-badge ${delivered ? 'delivered' : 'pending'}">${delivered ? 'Delivered' : 'Remaining'}</span><p>${escapeHtml(delivered ? deliveredAudit(customer) : 'Waiting for delivery')}</p><div class="delivery-dashboard-actions"><button class="secondary" data-delivery-details="${customer.id}">Open details</button>${delivered ? `<button class="secondary" data-reopen-dashboard-delivery="${customer.id}">Reopen delivery</button>` : ''}</div></article>`;
}

async function showAdminDeliveryDetails(consignmentId) {
  const delivery = await api(`/api/consignments/${consignmentId}`);
  const dialog = document.createElement('dialog');
  dialog.className = 'confirm-dialog delivery-details-dialog';
  dialog.innerHTML = `<section><div class="delivery-details-heading"><div><h2>${escapeHtml(delivery.customer_ref)} — ${escapeHtml(delivery.customer_name)}</h2><p>${escapeHtml(delivery.delivery_status === 'DELIVERED' ? deliveredAudit(delivery) : 'Waiting for delivery')}</p></div><button type="button" class="secondary" data-close>Close</button></div><div class="delivery-details-meta"><div><small>Total items</small><strong>${delivery.total_items}</strong></div><div><small>Total volume</small><strong>${delivery.total_cubic.toFixed(3)} m³</strong></div><div><small>Address</small><strong>${escapeHtml(delivery.sri_lankan_address || delivery.german_address || '—')}</strong></div></div><div class="tracking-table-wrap"><table class="table"><thead><tr><th>Description</th><th>Dimensions</th><th>Quantity</th></tr></thead><tbody>${delivery.items.map(item => `<tr><td>${escapeHtml(item.description || 'Cargo item')}</td><td>${item.height_cm} × ${item.width_cm} × ${item.depth_cm} cm</td><td>${item.quantity}</td></tr>`).join('') || '<tr><td colspan="3">No items added.</td></tr>'}</tbody></table></div></section>`;
  document.body.append(dialog);
  dialog.querySelector('[data-close]').onclick = () => dialog.close();
  dialog.addEventListener('close', () => dialog.remove());
  dialog.showModal();
}

async function openEmployeeShipment(shipment, pushHistory = true) {
  if (pushHistory) history.pushState({ view: 'shipment', shipmentId: shipment.id }, '', `#shipment-${shipment.id}`);
  const customers = await api(`/api/shipments/${shipment.id}/consignments`);
  const delivered = customers.filter(customer => customer.delivery_status === 'DELIVERED').length;
  app.innerHTML = `<main class="shipment-screen delivery-workspace"><header class="shipment-screen-header"><div><h1>${escapeHtml(shipment.name)}</h1><p>${escapeHtml(shipment.reference)}</p></div><button id="back-to-dashboard" class="secondary">← Back to shipments</button></header><section class="card delivery-board"><div class="delivery-board-heading"><div><p class="delivery-kicker">Delivery progress</p><h2>Customer deliveries</h2><p><strong>${delivered}</strong> of <strong>${customers.length}</strong> delivered</p></div><div class="delivery-progress-ring" style="--progress:${customers.length ? Math.round(delivered / customers.length * 100) : 0}%"><strong>${customers.length ? Math.round(delivered / customers.length * 100) : 0}%</strong></div></div><div class="delivery-progress-track"><span style="width:${customers.length ? delivered / customers.length * 100 : 0}%"></span></div><div class="delivery-filters" role="group" aria-label="Filter customer deliveries"><button class="active" data-delivery-filter="ALL">All <span>${customers.length}</span></button><button data-delivery-filter="PENDING">Remaining <span>${customers.length - delivered}</span></button><button data-delivery-filter="DELIVERED">Delivered <span>${delivered}</span></button></div><div class="cards delivery-cards">${customers.map(customer => employeeDeliveryCard(customer)).join('') || '<p class="delivery-empty">No customers in this shipment.</p>'}</div></section></main>`;
  document.querySelector('#back-to-dashboard').onclick = () => dashboard();
  app.querySelectorAll('[data-delivery]').forEach(button => button.onclick = () => openEmployeeDelivery(button.dataset.delivery, shipment));
  app.querySelectorAll('[data-mark-delivered]').forEach(button => button.onclick = () => confirmDelivery(customers.find(customer => customer.id === button.dataset.markDelivered), () => openEmployeeShipment(shipment, false)));
  app.querySelectorAll('[data-delivery-filter]').forEach(button => button.onclick = () => {
    app.querySelectorAll('[data-delivery-filter]').forEach(filter => filter.classList.toggle('active', filter === button));
    app.querySelectorAll('[data-delivery-card]').forEach(card => card.classList.toggle('hidden', button.dataset.deliveryFilter !== 'ALL' && card.dataset.status !== button.dataset.deliveryFilter));
  });
}

function employeeDeliveryCard(customer) {
  const delivered = customer.delivery_status === 'DELIVERED';
  const audit = delivered ? deliveredAudit(customer) : 'Waiting for delivery';
  return `<article class="card delivery-card ${delivered ? 'delivered' : ''}" data-delivery-card data-status="${customer.delivery_status}"><div class="delivery-card-main"><span class="delivery-check" aria-hidden="true">${delivered ? '✓' : ''}</span><div><div class="delivery-card-title"><h3>${escapeHtml(customer.customer_ref)} — ${escapeHtml(customer.customer_name)}</h3><span class="delivery-badge ${delivered ? 'delivered' : 'pending'}">${delivered ? 'Delivered' : 'Remaining'}</span></div><p>${escapeHtml(audit)}</p></div></div><div class="delivery-card-actions"><button class="secondary" data-delivery="${customer.id}">Open details</button>${delivered ? '' : `<button class="mark-delivered" data-mark-delivered="${customer.id}">Mark as delivered</button>`}</div></article>`;
}

function deliveredAudit(customer) {
  const person = customer.delivered_by?.full_name || customer.delivered_by?.username || 'Team member';
  const time = customer.delivered_at ? new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(customer.delivered_at)) : '';
  return `Delivered by ${person}${time ? ` · ${time}` : ''}`;
}

function confirmDelivery(customer, onSuccess) {
  const dialog = document.createElement('dialog');
  dialog.className = 'delivery-confirm-dialog';
  dialog.innerHTML = `<form><div class="delivery-confirm-icon" aria-hidden="true">✓</div><h2>Confirm delivery</h2><p>Confirm that all packages for this customer were delivered successfully.</p><div class="delivery-confirm-customer"><strong>${escapeHtml(customer.customer_ref)} — ${escapeHtml(customer.customer_name)}</strong></div><div class="delivery-confirm-actions"><button type="button" class="secondary" data-cancel>Cancel</button><button class="mark-delivered">Confirm delivered</button></div></form>`;
  document.body.append(dialog);
  dialog.querySelector('[data-cancel]').onclick = () => dialog.close();
  dialog.addEventListener('close', () => dialog.remove());
  dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); });
  dialog.querySelector('form').onsubmit = async event => {
    event.preventDefault();
    const submit = event.currentTarget.querySelector('.mark-delivered');
    submit.disabled = true;
    submit.textContent = 'Saving…';
    try {
      await api(`/api/consignments/${customer.id}/delivery-status`, { method: 'PATCH', body: JSON.stringify({ status: 'DELIVERED' }) });
      dialog.close();
      await onSuccess();
    } catch (error) { submit.disabled = false; submit.textContent = 'Confirm delivered'; message(event.currentTarget, error.message); }
  };
  dialog.showModal();
}

async function openEmployeeDelivery(id, shipment) {
  const delivery = await api(`/api/consignments/${id}/delivery-sheet`);
  app.innerHTML = `<main class="shipment-screen"><header class="shipment-screen-header"><div><h1>Delivery details</h1><p>Total items: ${delivery.totalItems}</p></div><button id="back-to-customers" class="secondary">← Back to customers</button></header><section class="card"><h2>${escapeHtml(delivery.customer.name)}</h2><p>Reference: ${escapeHtml(delivery.customer.reference)}</p><p>${escapeHtml(delivery.customer.address || '—')}</p><table class="table"><thead><tr><th>Description</th><th>Dimensions</th><th>Quantity</th></tr></thead><tbody>${delivery.items.map(item => `<tr><td>${escapeHtml(item.description || 'Cargo item')}</td><td>${item.height} × ${item.width} × ${item.depth} cm</td><td>${item.quantity}</td></tr>`).join('')}</tbody></table><button id="download-delivery">Print / Save delivery sheet</button></section></main>`;
  document.querySelector('#back-to-customers').onclick = () => openEmployeeShipment(shipment, false);
  document.querySelector('#download-delivery').onclick = () => window.print();
}

function fillProfileSettings(user) {
  const form = document.querySelector('#profile-settings-form');
  const values = { username:user.username, fullName:user.full_name, businessName:user.business_name, businessTagline:user.business_tagline, registrationNumber:user.registration_number, vatNumber:user.vat_number, businessLogo:user.business_logo, phone:user.phone, phoneSriLanka:user.phone_sri_lanka, email:user.email, website:user.website, businessAddress:user.business_address, sriLankanAddress:user.sri_lankan_address, defaultCurrency:user.default_currency || 'EUR', invoicePrefix:user.invoice_prefix || 'INV', paymentTermsDays:String(user.payment_terms_days ?? 14), invoiceAccentColor:user.invoice_accent_color || '#0D2B45', bankName:user.bank_name, accountHolder:user.account_holder, iban:user.iban, bic:user.bic };
  Object.entries(values).forEach(([key, value]) => form.elements[key].value = value || '');
  renderBusinessLogo(values.businessLogo);
  document.querySelector('#invoice-accent-value').textContent = values.invoiceAccentColor.toUpperCase();
}

async function saveProfileSettings(event) {
  event.preventDefault();
  const form = event.currentTarget;
  try {
    const { user } = await api('/api/profile', { method: 'PUT', body: JSON.stringify(Object.fromEntries(new FormData(form))) });
    currentUser = user;
    updateSidebarIdentity(user);
    document.title = `${user.business_name || 'Cargo Management'} · Settings`;
    showToast('Business settings saved.');
  } catch (error) { message(form, error.message); }
}

async function changeAdministratorPassword(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const values = Object.fromEntries(new FormData(form));
  if (values.newPassword !== values.confirmPassword) return message(form, 'New password and confirmation do not match.');
  try {
    await api('/api/profile/password', { method: 'PUT', body: JSON.stringify(values) });
    form.reset();
    alert('Password changed successfully. Sign in again with your new password.');
    login();
  } catch (error) { message(form, error.message); }
}

function fillForm(c) { const form = document.querySelector('#consignment-form'); const values = { customerRef:c.customer_ref, customerName:c.customer_name, customerId:c.customer_identity, billingEmail:c.billing_email, pickupContactName:c.pickup_contact_name, germanAddress:c.german_address, deliveryContactName:c.delivery_contact_name, sriLankanAddress:c.sri_lankan_address, phoneDE:c.phone_de, phoneLK:c.phone_lk, ratePerCubic:c.rate_per_cubic, deliveryCharge:c.delivery_charge, specialNote:c.special_note }; Object.entries(values).forEach(([key,value]) => form.elements[key].value = value || ''); if (form.elements.allItemsEntered) form.elements.allItemsEntered.checked = Boolean(c.all_items_entered); }

function renderDraftItems() {
  const editor = document.querySelector('#item-editor');
  const customerForm = document.querySelector('#consignment-form');
  const completionChecked = Boolean(customerForm.elements.allItemsEntered?.checked);
  document.querySelectorAll('.shipment-completion').forEach(completion => completion.remove());
  const rate = Number(customerForm.elements.ratePerCubic.value) || 0;
  const deliveryCharge = Number(customerForm.elements.deliveryCharge.value) || 0;
  const editingItem = editingDraftItemIndex === null ? null : draftItems[editingDraftItemIndex];
  const calculatedItems = draftItems.map(item => {
    const cubicPerItem = Number(item.height) * Number(item.width) * Number(item.depth) / 1_000_000;
    const itemRate = item.ratePerCubic === '' || item.ratePerCubic == null ? rate : Number(item.ratePerCubic);
    return { ...item, cubicPerItem, itemRate, amount: cubicPerItem * Number(item.quantity) * itemRate };
  });
  const totalCubic = calculatedItems.reduce((sum, item) => sum + item.cubicPerItem * Number(item.quantity), 0);
  const totalItems = calculatedItems.reduce((sum, item) => sum + Number(item.quantity), 0);
  const totalAmount = calculatedItems.reduce((sum, item) => sum + item.amount, 0);
  editor.innerHTML = `<section class="delivery-items draft-delivery-items"><h3>Delivery items — Draft customer</h3><p class="draft-notice">These items will be saved together when you click <strong>Save customer</strong>.</p><form id="draft-item-form" class="item-form"><label>Height (cm)<input name="height" type="number" min="0.01" step="0.01" required value="${editingItem?.height ?? ''}"></label><label>Width (cm)<input name="width" type="number" min="0.01" step="0.01" required value="${editingItem?.width ?? ''}"></label><label>Depth (cm)<input name="depth" type="number" min="0.01" step="0.01" required value="${editingItem?.depth ?? ''}"></label><label>No. items<input name="quantity" type="number" min="1" step="1" required value="${editingItem?.quantity ?? ''}"></label><label>Rate (€/m³)<input name="ratePerCubic" type="number" min="0" step="0.01" placeholder="${rate.toFixed(2)}" value="${editingItem?.ratePerCubic ?? ''}"></label><label class="description-field">Description<input name="description" value="${escapeHtml(editingItem?.description ?? '')}"></label><button>${editingItem ? 'Save item changes' : 'Add item'}</button>${editingItem ? '<button type="button" id="cancel-draft-edit" class="secondary">Cancel</button>' : ''}</form><div class="items-table-toolbar"><div><strong>Delivery items</strong><span class="items-row-count">${calculatedItems.length} items</span><small>Scroll inside the table to view all items</small></div><label>Search items<input class="items-table-search" type="search" placeholder="Description or dimensions"></label></div><p class="items-scroll-hint">Swipe left or right to view all columns and item actions.</p><div class="items-table-scroll" tabindex="0" role="region" aria-label="Scrollable delivery items table"><table class="table items-table"><thead><tr><th>No.</th><th>Height</th><th>Width</th><th>Depth</th><th>Items</th><th>Rate (€/m³)</th><th>Cubic meter (m³)</th><th>Amount (€)</th><th>Description</th><th>Actions</th></tr></thead><tbody>${calculatedItems.map((item, index) => `<tr><td>${index + 1}</td><td>${item.height}</td><td>${item.width}</td><td>${item.depth}</td><td>${item.quantity}</td><td>€${item.itemRate.toFixed(2)}</td><td>${item.cubicPerItem.toFixed(3)}</td><td>€${item.amount.toFixed(2)}</td><td>${escapeHtml(item.description)}</td><td><button type="button" class="secondary" data-edit-draft-item="${index}">Edit</button> <button type="button" class="secondary" data-remove-draft-item="${index}">Remove</button></td></tr>`).join('') || '<tr><td colspan="10" class="empty-table">No draft items added yet.</td></tr>'}</tbody></table></div><div class="shipment-totals"><div><span>Total cubic (m³)</span><strong>${totalCubic.toFixed(3)}</strong></div><div><span>Total items</span><strong>${totalItems}</strong></div><div><span>Total (€)</span><strong>€${totalAmount.toFixed(2)}</strong></div><div><span>Delivery charge (€)</span><strong>€${deliveryCharge.toFixed(2)}</strong></div><div><span>Final total (€)</span><strong>€${(totalAmount + deliveryCharge).toFixed(2)}</strong></div></div></section>`;
  const completion = document.createElement('div');
  completion.className = 'shipment-completion';
  completion.innerHTML = `<label class="items-entered"><input name="allItemsEntered" form="consignment-form" type="checkbox" ${completionChecked ? 'checked' : ''}> All items are entered</label>`;
  editor.querySelector('.items-table-scroll').after(completion);
  renderDocumentActions();
  configureItemsTable(editor);
  const form = editor.querySelector('#draft-item-form');
  enableItemEnterNavigation(form);
  form.onsubmit = event => {
    event.preventDefault();
    const item = Object.fromEntries(new FormData(form));
    if (editingDraftItemIndex === null) draftItems.push(item);
    else draftItems[editingDraftItemIndex] = item;
    editingDraftItemIndex = null;
    renderDraftItems();
  };
  editor.querySelector('#cancel-draft-edit')?.addEventListener('click', () => { editingDraftItemIndex = null; renderDraftItems(); });
  editor.querySelectorAll('[data-edit-draft-item]').forEach(button => button.onclick = () => { editingDraftItemIndex = Number(button.dataset.editDraftItem); renderDraftItems(); });
  editor.querySelectorAll('[data-remove-draft-item]').forEach(button => button.onclick = () => { draftItems.splice(Number(button.dataset.removeDraftItem), 1); editingDraftItemIndex = null; renderDraftItems(); });
}

function updateCustomerSwitcher(consignment = null) { const button = document.querySelector('#customer-switcher'); if (!button) return; const heading = button.querySelector('.customer-switcher-copy strong'); const label = button.querySelector('.customer-switcher-label'); const meta = button.querySelector('.customer-switcher-meta'); if (heading) heading.textContent = 'Select customer'; label.textContent = consignment ? `${consignment.customer_ref} · ${consignment.customer_name}` : ''; label.style.display = consignment ? 'block' : 'none'; meta.textContent = ''; }

function renderItems() {
  const editor = document.querySelector('#item-editor');
  const c = activeConsignment;
  updateCustomerSwitcher(c);
  const editingItem = c.items.find(item => item.id === editingItemId);
  if (!editingItem) editingItemId = null;
  editor.innerHTML = `<section class="delivery-items"><h3>Delivery items — ${escapeHtml(c.customer_ref)}</h3><form id="item-form" class="item-form"><label>Height (cm)<input name="height" type="number" min="0.01" step="0.01" required value="${editingItem?.height_cm ?? ''}"></label><label>Width (cm)<input name="width" type="number" min="0.01" step="0.01" required value="${editingItem?.width_cm ?? ''}"></label><label>Depth (cm)<input name="depth" type="number" min="0.01" step="0.01" required value="${editingItem?.depth_cm ?? ''}"></label><label>No. items<input name="quantity" type="number" min="1" step="1" required value="${editingItem?.quantity ?? ''}"></label><label>Rate (€/m³)<input name="ratePerCubic" type="number" min="0" step="0.01" placeholder="${Number(c.rate_per_cubic).toFixed(2)}" value="${editingItem?.rate_per_cubic ?? ''}"></label><label class="description-field">Description<input name="description" value="${escapeHtml(editingItem?.description ?? '')}"></label><button>${editingItem ? 'Save changes' : 'Add item'}</button>${editingItem ? '<button type="button" id="cancel-item-edit" class="secondary">Cancel</button>' : ''}</form><div class="items-table-toolbar"><div><strong>Delivery items</strong><span class="items-row-count">${c.items.length} items</span><small>Scroll inside the table to view all items</small></div><label>Search items<input class="items-table-search" type="search" placeholder="Description or dimensions"></label></div><p class="items-scroll-hint">Swipe left or right to view all columns and item actions.</p><div class="items-table-scroll" tabindex="0" role="region" aria-label="Scrollable delivery items table"><table class="table items-table"><thead><tr><th>No.</th><th>Height</th><th>Width</th><th>Depth</th><th>Items</th><th>Rate (€/m³)</th><th>Cubic meter (m³)</th><th>Amount (€)</th><th>Description</th><th>Actions</th></tr></thead><tbody>${c.items.map((i, index) => `<tr><td>${index + 1}</td><td>${i.height_cm}</td><td>${i.width_cm}</td><td>${i.depth_cm}</td><td>${i.quantity}</td><td>€${Number(i.rate_per_cubic ?? c.rate_per_cubic).toFixed(2)}</td><td>${i.cubic_per_item.toFixed(3)}</td><td>€${i.amount.toFixed(2)}</td><td>${escapeHtml(i.description)}</td><td><button class="secondary" data-edit-item="${i.id}">Edit</button> <button class="secondary" data-remove-item="${i.id}">Remove</button></td></tr>`).join('') || '<tr><td colspan="10" class="empty-table">No delivery items added yet.</td></tr>'}</tbody></table></div><div class="shipment-totals"><div><span>Total cubic (m³)</span><strong>${c.total_cubic.toFixed(3)}</strong></div><div><span>Total items</span><strong>${c.total_items}</strong></div><div><span>Total (€)</span><strong>€${c.total_amount.toFixed(2)}</strong></div><div><span>Delivery charge (€)</span><strong>€${c.delivery_charge.toFixed(2)}</strong></div><div><span>Final total (€)</span><strong>€${c.final_total.toFixed(2)}</strong></div></div></section>`;
  let completion = document.querySelector('.shipment-completion');
  if (!completion) {
    completion = document.createElement('div');
    completion.className = 'shipment-completion';
    completion.innerHTML = '<label class="items-entered"><input name="allItemsEntered" form="consignment-form" type="checkbox"> All items are entered</label>';
  }
  completion.querySelector('input').checked = Boolean(c.all_items_entered);
  editor.querySelector('.items-table-scroll').after(completion);
  renderDocumentActions(c);
  configureItemsTable(editor);
  const itemForm = editor.querySelector('#item-form'); enableItemEnterNavigation(itemForm); itemForm.addEventListener('submit', async event => { event.preventDefault(); try { const path = editingItemId ? `/api/items/${editingItemId}` : `/api/consignments/${c.id}/items`; activeConsignment = await api(path, { method: editingItemId ? 'PUT' : 'POST', body:JSON.stringify(Object.fromEntries(new FormData(event.currentTarget))) }); editingItemId = null; renderItems(); } catch(error) { message(event.currentTarget,error.message); } }); editor.querySelector('#cancel-item-edit')?.addEventListener('click', () => { editingItemId = null; renderItems(); }); editor.querySelectorAll('[data-edit-item]').forEach(button => button.onclick = () => { editingItemId = button.dataset.editItem; renderItems(); }); editor.querySelectorAll('[data-remove-item]').forEach(button => button.onclick = async () => { activeConsignment = await api(`/api/items/${button.dataset.removeItem}`, { method:'DELETE' }); if (editingItemId === button.dataset.removeItem) editingItemId = null; renderItems(); }); }

function configureItemsTable(editor) {
  const search = editor.querySelector('.items-table-search');
  const count = editor.querySelector('.items-row-count');
  const rows = [...editor.querySelectorAll('.items-table tbody tr')].filter(row => !row.querySelector('.empty-table'));
  if (!search || !count) return;
  search.addEventListener('input', event => {
    const query = event.currentTarget.value.trim().toLowerCase();
    let visible = 0;
    rows.forEach(row => {
      const matches = !query || row.textContent.toLowerCase().includes(query);
      row.classList.toggle('items-filtered-out', !matches);
      if (matches) visible++;
    });
    count.textContent = query ? `${visible} of ${rows.length} items` : `${rows.length} items`;
  });
}

function renderDocumentActions(consignment = null) {
  const pageActionBar = document.querySelector('.page-action-bar');
  if (!pageActionBar) return;
  pageActionBar.querySelector('.payment-dropdown')?.remove();
  pageActionBar.querySelector('.documents-dropdown')?.remove();
  const paymentDropdown = document.createElement('details');
  paymentDropdown.className = 'shipment-action-dropdown payment-dropdown';
  paymentDropdown.innerHTML = '<summary>Payment information</summary>';
  pageActionBar.append(paymentDropdown);
  renderPaymentInformation(paymentDropdown, consignment);
  const invoiceActions = document.createElement('div');
  invoiceActions.className = 'invoice-actions';
  const emailHistory = consignment?.latest_invoice?.email_history || [];
  const lastEmail = emailHistory[emailHistory.length - 1];
  const canSend = Boolean(consignment?.billing_email);
  invoiceActions.innerHTML = `<div class="document-buttons"><button type="button" id="preview-invoice" class="secondary" ${consignment ? '' : 'disabled'}>Preview invoice</button><button type="button" id="download-packing-list" class="secondary" ${consignment ? '' : 'disabled'}>Download packing list</button><button type="button" id="issue-invoice" ${consignment ? '' : 'disabled'}>Print invoice</button><button type="button" id="send-invoice" ${canSend ? '' : 'disabled'} title="${!consignment ? 'Save or load a customer first.' : !consignment.billing_email ? 'Add and save a billing email before sending.' : ''}">${lastEmail ? 'Resend Invoice' : 'Send Invoice'}</button><button type="button" id="print-qr-labels" class="qr-label-action" ${consignment?.total_items ? '' : 'disabled'} title="${consignment?.total_items ? 'Print one QR label for each box.' : 'Add delivery items before printing labels.'}">Print QR</button></div>${lastEmail ? `<div class="invoice-email-status">✓ Sent to <span>${escapeHtml(lastEmail.recipient)}</span></div>` : ''}`;
  if (!document.querySelector('#invoice-email-styles')) document.head.insertAdjacentHTML('beforeend', '<style id="invoice-email-styles">.shipment-page .page-action-bar .invoice-actions{width:min(100%,1180px)!important;display:block!important}.document-buttons{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:.65rem;width:100%}.document-buttons button{width:100%;min-width:0!important}.document-buttons .qr-label-action{color:#fff;background:#20283a}.document-buttons .qr-label-action:hover{background:#303b51}.invoice-email-status{display:flex;align-items:center;justify-content:center;gap:.3rem;width:100%;margin-top:.8rem;padding:.65rem .8rem;border:1px solid #a9dec8;border-radius:8px;color:#087443;background:#f1fbf6;font-size:.8rem;font-weight:700;overflow-wrap:anywhere}.invoice-email-dialog,.qr-label-dialog{width:min(560px,calc(100% - 2rem))}.invoice-email-summary,.qr-label-summary{padding:.85rem;border:1px solid #e3e7ed;border-radius:9px;background:#f7f8fa}.invoice-email-summary span,.invoice-email-summary strong,.qr-label-summary span,.qr-label-summary strong{display:block}.invoice-email-summary span,.qr-label-summary span{color:#697386;font-size:.76rem}.invoice-email-summary strong,.qr-label-summary strong{margin-top:.2rem}.invoice-email-dialog textarea{width:100%;min-height:130px;resize:vertical;border:1px solid #cbd1dc;border-radius:7px;padding:.75rem;font:inherit;line-height:1.5}.qr-label-dialog form{gap:1rem}.qr-label-dialog .qr-label-fields{display:grid;grid-template-columns:1fr 1fr;gap:.8rem}.qr-label-dialog .qr-label-fields label{font-size:.82rem}.qr-label-dialog .qr-label-fields label:last-child{grid-column:1/-1}.qr-custom-size-fields{display:none;grid-column:1/-1;grid-template-columns:1fr 1fr;gap:.8rem}.qr-custom-size-fields.is-visible{display:grid}.qr-label-preview{display:flex;align-items:center;gap:1rem;padding:.8rem;border:1px solid #e3e7ed;border-radius:9px;background:#fff}.qr-label-preview img{width:76px;height:76px;object-fit:contain}.qr-label-preview strong,.qr-label-preview span{display:block}.qr-label-preview span{margin-top:.25rem;color:#697386;font-size:.78rem}.qr-label-loading{color:#697386;font-size:.82rem}@media(max-width:850px){.document-buttons{grid-template-columns:repeat(3,minmax(0,1fr))}}@media(max-width:600px){.document-buttons{grid-template-columns:repeat(2,minmax(0,1fr))}.qr-label-dialog .qr-label-fields{grid-template-columns:1fr}.qr-custom-size-fields{grid-template-columns:1fr}.qr-label-dialog .qr-label-fields label:last-child{grid-column:auto}}@media(max-width:480px){.document-buttons{grid-template-columns:1fr}.invoice-email-status{align-items:flex-start;flex-direction:column}}</style>');
  const documentsDropdown = document.createElement('details');
  documentsDropdown.className = 'shipment-action-dropdown documents-dropdown';
  documentsDropdown.innerHTML = '<summary>Documents</summary>';
  documentsDropdown.append(invoiceActions);
  pageActionBar.append(documentsDropdown);
  if (!consignment) return;
  invoiceActions.querySelector('#preview-invoice').onclick = () => openInvoice(consignment, false, document.querySelector('#item-editor'));
  invoiceActions.querySelector('#download-packing-list').onclick = () => window.open(`/api/consignments/${consignment.id}/packing-list`, '_blank');
  invoiceActions.querySelector('#issue-invoice').onclick = () => printIssuedInvoice(consignment, document.querySelector('#item-editor'));
  invoiceActions.querySelector('#send-invoice').onclick = () => showSendInvoiceDialog(consignment);
  invoiceActions.querySelector('#print-qr-labels').onclick = () => showQrLabelDialog(consignment);
}

async function loadQrLabelData(consignment) {
  if (!consignment.latest_invoice) {
    const issued = await api(`/api/consignments/${consignment.id}/invoices`, { method: 'POST', body: '{}' });
    consignment.latest_invoice = { id: issued.id, invoice_number: issued.invoiceNumber, status: 'ISSUED', email_history: [] };
  }
  return api(`/api/invoices/${consignment.latest_invoice.id}/qr-label`);
}

function showQrLabelDialog(consignment) {
  const totalItems = Number(consignment.total_items || 0);
  const dialog = document.createElement('dialog');
  dialog.className = 'confirm-dialog qr-label-dialog';
  dialog.innerHTML = `<form method="dialog"><h2>Print QR labels</h2><p>Create one individual sticker for each box in this consignment.</p><div class="qr-label-summary"><span>Customer and shipment</span><strong>${escapeHtml(consignment.customer_ref)} · ${escapeHtml(consignment.shipment_reference || consignment.shipment_name || 'Shipment')}</strong><span>${totalItems} labels will be numbered 01–${String(totalItems).padStart(2, '0')}.</span></div><div class="qr-label-fields"><label>Printer<select name="printer" data-printer-select><option value="system">System printer (browser)</option></select></label><label>Label size<select name="labelSize"><option value="100x150">100 × 150 mm (4 × 6 in)</option><option value="100x100">100 × 100 mm (4 × 4 in)</option><option value="custom">Custom size</option></select></label><label>Print labels<select name="printMode"><option value="all">All boxes (01–${String(totalItems).padStart(2, '0')})</option><option value="one">One box only</option></select></label><label>Start from<input name="start" type="number" min="1" max="${totalItems}" value="1" required></label><label>Quantity<input name="quantity" type="number" min="1" max="${totalItems}" value="${totalItems}" required></label><div class="qr-custom-size-fields" aria-live="polite"><label>Width (mm)<input name="customWidth" type="number" min="20" max="300" step="0.1" value="100" disabled required></label><label>Height (mm)<input name="customHeight" type="number" min="20" max="300" step="0.1" value="150" disabled required></label></div></div><p class="printer-agent-status" role="status">Browser printing is selected. Use your print dialog to print or save a PDF.</p><div class="qr-label-preview"><span class="qr-label-loading">Loading label preview…</span></div><div class="confirm-dialog-actions"><button type="button" class="secondary" data-cancel>Cancel</button><button type="submit" class="qr-label-action" disabled>Print / Save PDF</button></div></form>`;
  document.body.append(dialog);
  const form = dialog.querySelector('form');
  const printButton = form.querySelector('button[type="submit"]');
  const preview = form.querySelector('.qr-label-preview');
  const printerSelect = form.querySelector('[data-printer-select]');
  const printerStatus = form.querySelector('.printer-agent-status');
  const updatePrintButton = () => { printButton.textContent = printerSelect.value === 'system' ? `Print ${totalItems} labels / Save PDF` : `Print ${totalItems} labels`; };
  const labelSizeSelect = form.querySelector('[name="labelSize"]');
  const customSizeFields = form.querySelector('.qr-custom-size-fields');
  const customSizeInputs = [...customSizeFields.querySelectorAll('input')];
  let qrDataUrl = null;
  printerSelect.addEventListener('change', updatePrintButton);
  updatePrintButton();
  const updateCustomSizeVisibility = () => {
    const custom = labelSizeSelect.value === 'custom';
    customSizeFields.classList.toggle('is-visible', custom);
    customSizeInputs.forEach(input => { input.disabled = !custom; });
  };
  labelSizeSelect.addEventListener('change', updateCustomSizeVisibility);
  updateCustomSizeVisibility();
  dialog.querySelector('[data-cancel]').onclick = () => dialog.close();
  dialog.addEventListener('close', () => dialog.remove());
  dialog.showModal();
  getLocalPrinters().then(({ printers }) => {
    printerSelect.innerHTML = '<option value="system">System printer (browser)</option>' + printers.map(printer => `<option value="${escapeHtml(printer)}">${escapeHtml(printer)} · direct</option>`).join('');
    printerStatus.textContent = printers.length ? `${printers.length} printer${printers.length === 1 ? '' : 's'} detected through QZ Tray.` : 'QZ Tray is connected, but no printers were found.';
  }).catch(() => {
    printerStatus.textContent = 'QZ Tray not detected. Browser printing is available.';
  });
  loadQrLabelData(consignment).then(data => {
    if (typeof data.qrDataUrl !== 'string' || !data.qrDataUrl.startsWith('data:image/')) throw new Error('The server returned an invalid QR image.');
    qrDataUrl = data.qrDataUrl;
    const image = document.createElement('img');
    image.alt = 'QR label preview';
    image.src = qrDataUrl;
    const description = document.createElement('span');
    description.innerHTML = `<strong>Box 01 of ${totalItems}</strong><span>Customer reference, shipment reference, and box sequence will be printed.</span>`;
    preview.replaceChildren(image, description);
    printButton.disabled = false;
    updatePrintButton();
  }).catch(error => { preview.replaceChildren(Object.assign(document.createElement('span'), { className: 'error', textContent: error.message })); });
  form.onsubmit = async event => {
    event.preventDefault();
    if (!qrDataUrl) return;
    const values = Object.fromEntries(new FormData(form));
    const start = Math.max(1, Number(values.start));
    const quantity = values.printMode === 'one' ? 1 : Math.min(totalItems, Number(values.quantity));
    if (!Number.isInteger(start) || !Number.isInteger(quantity) || start + quantity - 1 > totalItems) return message(form, `Choose a valid range between 1 and ${totalItems}.`);
    const customWidth = Number(values.customWidth);
    const customHeight = Number(values.customHeight);
    if (values.labelSize === 'custom' && (!Number.isFinite(customWidth) || !Number.isFinite(customHeight) || customWidth < 20 || customWidth > 300 || customHeight < 20 || customHeight > 300)) return message(form, 'Enter a custom width and height between 20 mm and 300 mm.');
    try {
      await printQrLabels(consignment, qrDataUrl, start, quantity, totalItems, values.labelSize, customWidth, customHeight, values.printer);
      dialog.close();
    } catch (error) {
      message(form, error.message || 'The labels could not be printed.');
    }
  };
}

async function printQrLabels(consignment, qrDataUrl, start, quantity, totalItems, labelSize = '100x150', customWidth, customHeight, printer = 'system') {
  const labels = Array.from({ length: quantity }, (_, index) => { const number = start + index; return `<article class="qr-box-label"><img src="${qrDataUrl}" alt="QR code"><strong>${escapeHtml(consignment.customer_ref || 'Customer')}</strong><span>${escapeHtml(consignment.shipment_reference || consignment.shipment_name || 'Shipment')}</span><b>BOX ${String(number).padStart(2, '0')} / ${String(totalItems).padStart(2, '0')}</b></article>`; }).join('');
  const width = labelSize === 'custom' ? customWidth : 100;
  const height = labelSize === '100x100' ? 100 : labelSize === 'custom' ? customHeight : 150;
  if (printer !== 'system') {
    await printQrLabelsWithAgent(printer, labels, width, height);
    showToast(`Sent ${quantity} label${quantity === 1 ? '' : 's'} to ${printer}.`);
    return;
  }
  const printWindow = window.open('', '_blank');
  if (!printWindow) return showToast('Allow pop-ups to print QR labels.', 'error');
  const dimensions = `${width}mm ${height}mm`;
  printWindow.document.write(`<!doctype html><html><head><title>QR labels · ${escapeHtml(consignment.customer_ref)}</title><style>@page{size:${dimensions};margin:0}*{box-sizing:border-box}html,body{margin:0;padding:0;background:#fff;font-family:Arial,sans-serif}.qr-box-label{width:${width}mm;height:${height}mm;display:flex;align-items:center;flex-direction:column;padding:12mm 8mm 8mm;border-bottom:1px dashed #bbb;text-align:center;page-break-after:always}.qr-box-label img{width:58mm;height:58mm;object-fit:contain}.qr-box-label strong{margin-top:7mm;font-size:19pt}.qr-box-label span{margin-top:3mm;font-size:11pt}.qr-box-label b{margin-top:6mm;font-size:16pt;letter-spacing:.08em}@media print{.qr-box-label{border:0}}</style></head><body>${labels}</body></html>`);
  printWindow.document.close();
  printWindow.onload = () => printWindow.print();
}

function showSendInvoiceDialog(consignment) {
  const invoice = consignment.latest_invoice;
  const dialog = document.createElement('dialog');
  dialog.className = 'confirm-dialog invoice-email-dialog';
  const defaultMessage = invoice ? `Please find your invoice ${invoice.invoice_number} attached.` : 'Please find your invoice attached.';
  const invoiceLabel = invoice?.invoice_number || 'A permanent invoice number will be created';
  const attachmentLabel = invoice ? `Invoice-${invoice.invoice_number}.pdf` : 'The issued invoice PDF will be attached';
  dialog.innerHTML = `<form><h2>Send Invoice</h2><p>The same official invoice PDF used for printing will be sent to the saved billing email.</p><div class="invoice-email-summary"><span>Invoice</span><strong>${escapeHtml(invoiceLabel)}</strong></div><div class="invoice-email-summary"><span>Recipient</span><strong>${escapeHtml(consignment.billing_email)}</strong></div><div class="invoice-email-summary"><span>Attachment</span><strong>${escapeHtml(attachmentLabel)}</strong></div><label>Short message<textarea name="message" maxlength="1000">${escapeHtml(defaultMessage)}</textarea></label><div class="confirm-dialog-actions"><button type="button" class="secondary" data-cancel>Cancel</button><button>Send Invoice</button></div></form>`;
  document.body.append(dialog);
  dialog.querySelector('[data-cancel]').onclick = () => dialog.close();
  dialog.addEventListener('close', () => dialog.remove());
  dialog.querySelector('form').onsubmit = async event => {
    event.preventDefault();
    const button = event.currentTarget.querySelector('button:not([type="button"])');
    button.disabled = true;
    button.textContent = 'Sending…';
    try {
      if (!consignment.latest_invoice) {
        const issued = await api(`/api/consignments/${consignment.id}/invoices`, { method: 'POST', body: '{}' });
        consignment.latest_invoice = { id: issued.id, invoice_number: issued.invoiceNumber, status: 'ISSUED', email_history: [] };
      }
      const issuedInvoice = consignment.latest_invoice;
      const sent = await api(`/api/invoices/${issuedInvoice.id}/send`, { method: 'POST', body: JSON.stringify({ recipient: consignment.billing_email, message: event.currentTarget.elements.message.value }) });
      consignment.latest_invoice.email_history.push({ recipient: sent.recipient, message: sent.message, status: sent.status, sentAt: sent.sentAt });
      dialog.close();
      renderDocumentActions(consignment);
      showToast(`Invoice ${issuedInvoice.invoice_number} sent to ${sent.recipient}.`);
    } catch (error) {
      button.disabled = false;
      button.textContent = 'Send Invoice';
      message(event.currentTarget, error.message);
    }
  };
  dialog.showModal();
}

function renderPaymentInformation(pageActionBar, consignment) {
  const payment = document.createElement('section');
  payment.className = 'payment-information';
  const total = Number(consignment?.final_total || 0);
  const grossTotal = Number(consignment?.gross_total ?? total);
  const discount = Number(consignment?.discount || 0);
  const paid = Number(consignment?.amount_paid || 0);
  const balance = Number(consignment?.balance_due ?? total);
  const status = consignment?.payment_status || 'UNPAID';
  const statusLabel = { UNPAID: 'Unpaid', PARTIALLY_PAID: 'Partially Paid', PAID: 'Paid' }[status];
  const today = new Date().toISOString().slice(0, 10);
  payment.innerHTML = `<h3>Payment Information</h3><form class="payment-form"><label>Payment Method<select name="method" ${!consignment || status === 'PAID' ? 'disabled' : ''}><option value="BANK_TRANSFER">Bank Transfer</option><option value="CASH">Cash</option><option value="CARD">Card</option><option value="OTHER">Other</option></select></label><label>Invoice Total<input value="€${grossTotal.toFixed(2)}" readonly></label><label>Discount (€)<input class="payment-discount" type="number" min="0" max="${Math.max(0, grossTotal - paid).toFixed(2)}" step="0.01" value="${discount.toFixed(2)}" ${!consignment ? 'disabled' : ''}></label><label>Amount Paid<input name="amount" type="number" min="0.01" max="${balance.toFixed(2)}" step="0.01" placeholder="€0.00" ${!consignment || status === 'PAID' ? 'disabled' : ''}></label><label>Balance Due<input value="€${balance.toFixed(2)}" readonly></label><label>Payment Status<span class="payment-status status-${status.toLowerCase()}">${statusLabel}</span></label><label>Payment Date<input name="paymentDate" type="date" value="${today}" ${!consignment || status === 'PAID' ? 'disabled' : ''}></label><label>Payment Reference<input name="reference" maxlength="100" placeholder="Transaction reference" ${!consignment || status === 'PAID' ? 'disabled' : ''}></label><button ${!consignment || status === 'PAID' ? 'disabled' : ''}>Record Payment</button></form><div class="payment-information-footer"><button type="button" class="payment-history-link" ${consignment ? '' : 'disabled'}>View payment history (${consignment?.payments?.length || 0})</button><span>Discount and balance are calculated automatically.</span></div>`;
  pageActionBar.append(payment);
  if (!consignment) return;
  payment.querySelector('.payment-discount').onchange = async event => {
    const input = event.currentTarget;
    input.disabled = true;
    try {
      activeConsignment = await api(`/api/consignments/${consignment.id}/discount`, { method: 'PATCH', body: JSON.stringify({ discount: input.value }) });
      renderItems();
      showToast('Discount updated. Invoice total and balance were recalculated.');
    } catch (error) {
      input.disabled = false;
      input.value = discount.toFixed(2);
      message(payment, error.message);
    }
  };
  payment.querySelector('.payment-form').onsubmit = async event => {
    event.preventDefault();
    const button = event.currentTarget.querySelector('button');
    button.disabled = true;
    button.textContent = 'Recording…';
    try {
      activeConsignment = await api(`/api/consignments/${consignment.id}/payments`, { method: 'POST', body: JSON.stringify(Object.fromEntries(new FormData(event.currentTarget))) });
      renderItems();
      showToast('Payment recorded successfully.');
    } catch (error) {
      button.disabled = false;
      button.textContent = 'Record Payment';
      message(payment, error.message);
    }
  };
  payment.querySelector('.payment-history-link').onclick = () => showPaymentHistory(consignment);
}

function showPaymentHistory(consignment) {
  const methodLabels = { BANK_TRANSFER: 'Bank transfer', CASH: 'Cash', CARD: 'Card', OTHER: 'Other' };
  const dialog = document.createElement('dialog');
  dialog.className = 'payment-history-dialog';
  const rows = consignment.payments?.map(payment => `<tr class="${payment.status === 'VOID' ? 'void-payment-row' : ''}"><td>${new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date(payment.payment_date))}</td><td>€${Number(payment.amount).toFixed(2)}</td><td>${methodLabels[payment.method] || escapeHtml(payment.method)}</td><td>${escapeHtml(payment.reference || '—')}</td><td>${escapeHtml(payment.recorded_by || '—')}</td><td><span class="payment-record-status ${payment.status === 'VOID' ? 'void' : 'active'}">${payment.status === 'VOID' ? 'Voided' : 'Active'}</span>${payment.status === 'VOID' ? `<small class="void-payment-reason">${escapeHtml(payment.void_reason)}<br>By ${escapeHtml(payment.voided_by || 'Administrator')}</small>` : ''}</td><td>${payment.status === 'VOID' ? '' : `<button type="button" class="void-payment-button" data-void-payment="${payment.id}">Void</button>`}</td></tr>`).join('');
  dialog.innerHTML = `<section><header><div><h2>Payment history</h2><p>${escapeHtml(consignment.customer_ref)} — ${escapeHtml(consignment.customer_name)}</p></div><button type="button" class="secondary" aria-label="Close">×</button></header>${rows ? `<div class="payment-history-table-wrap"><table class="table"><thead><tr><th>Date</th><th>Amount</th><th>Method</th><th>Reference</th><th>Recorded by</th><th>Status</th><th>Action</th></tr></thead><tbody>${rows}</tbody></table></div>` : '<p class="payment-history-empty">No payments have been recorded yet.</p>'}<footer><strong>Total active payments</strong><strong>€${Number(consignment.amount_paid || 0).toFixed(2)}</strong></footer></section>`;
  document.body.append(dialog);
  dialog.querySelector('header button').onclick = () => dialog.close();
  dialog.querySelectorAll('[data-void-payment]').forEach(button => button.onclick = () => {
    const payment = consignment.payments.find(item => item.id === button.dataset.voidPayment);
    dialog.close();
    showVoidPaymentDialog(payment, consignment);
  });
  dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); });
  dialog.addEventListener('close', () => dialog.remove());
  dialog.showModal();
}

function showVoidPaymentDialog(payment, consignment) {
  const methodLabels = { BANK_TRANSFER: 'Bank transfer', CASH: 'Cash', CARD: 'Card', OTHER: 'Other' };
  const dialog = document.createElement('dialog');
  dialog.className = 'void-payment-dialog';
  dialog.innerHTML = `<form><div class="void-dialog-icon" aria-hidden="true">!</div><h2>Void Payment</h2><p class="void-dialog-intro">The original transaction will remain in payment history and the balance will be recalculated.</p><dl><div><dt>Payment amount</dt><dd>€${Number(payment.amount).toFixed(2)}</dd></div><div><dt>Payment date</dt><dd>${new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date(payment.payment_date))}</dd></div><div><dt>Payment method</dt><dd>${methodLabels[payment.method] || escapeHtml(payment.method)}</dd></div><div><dt>Reference</dt><dd>${escapeHtml(payment.reference || '—')}</dd></div></dl><label>Reason for voiding<textarea name="reason" minlength="5" maxlength="300" required placeholder="Explain what was entered incorrectly"></textarea></label><label>Administrator Password<input name="password" type="password" autocomplete="current-password" required></label><p class="void-dialog-warning">This action preserves the payment as a voided audit record.</p><div class="void-dialog-actions"><button type="button" class="secondary" data-cancel>Cancel</button><button class="danger-button">Void Payment</button></div></form>`;
  document.body.append(dialog);
  dialog.querySelector('[data-cancel]').onclick = () => dialog.close();
  dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); });
  dialog.addEventListener('close', () => dialog.remove());
  dialog.querySelector('form').onsubmit = async event => {
    event.preventDefault();
    const button = event.currentTarget.querySelector('.danger-button');
    button.disabled = true;
    button.textContent = 'Voiding…';
    try {
      activeConsignment = await api(`/api/payments/${payment.id}/void`, { method: 'PATCH', body: JSON.stringify(Object.fromEntries(new FormData(event.currentTarget))) });
      dialog.close();
      renderItems();
      showToast('Payment voided. Balance and status were recalculated.');
    } catch (error) {
      button.disabled = false;
      button.textContent = 'Void Payment';
      message(event.currentTarget, error.message);
    }
  };
  dialog.showModal();
}

function enableItemEnterNavigation(form) {
  const fields = ['height', 'width', 'depth', 'quantity', 'ratePerCubic', 'description'].map(name => form.elements[name]).filter(Boolean);
  const submitButton = form.querySelector('button:not([type="button"])');
  form.addEventListener('keydown', event => {
    if (!fields.includes(event.target)) return;
    const currentIndex = fields.indexOf(event.target);
    if (event.key === 'Enter') {
      event.preventDefault();
      const next = fields[currentIndex + 1] || submitButton;
      next?.focus();
    }
    if (event.key === 'Backspace' && event.target.value === '' && currentIndex > 0) {
      event.preventDefault();
      const previous = fields[currentIndex - 1];
      previous.focus();
      if (previous.type !== 'number') previous.setSelectionRange?.(previous.value.length, previous.value.length);
    }
  });
}
function escapeHtml(value) { return String(value ?? '').replace(/[&<>'"]/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[char])); }
async function printIssuedInvoice(consignment, messageTarget) {
  const invoiceWindow = window.open('', '_blank');
  if (!invoiceWindow) return message(messageTarget, 'Allow pop-ups to print an invoice.');
  invoiceWindow.document.write('<title>Preparing invoice…</title><p style="font-family:system-ui;padding:2rem">Preparing official invoice PDF…</p>');
  try {
    if (!consignment.latest_invoice) {
      const issued = await api(`/api/consignments/${consignment.id}/invoices`, { method: 'POST', body: '{}' });
      consignment.latest_invoice = { id: issued.id, invoice_number: issued.invoiceNumber, status: 'ISSUED', email_history: [] };
      renderDocumentActions(consignment);
    }
    invoiceWindow.location.replace(`/api/invoices/${consignment.latest_invoice.id}/pdf`);
  } catch (error) {
    invoiceWindow.close();
    message(messageTarget, error.message);
  }
}
async function openInvoice(consignment, issue, messageTarget) {
  const invoiceWindow = window.open('', '_blank');
  if (!invoiceWindow) return message(messageTarget, 'Allow pop-ups to preview or print an invoice.');
  invoiceWindow.document.write('<title>Preparing invoice…</title><p style="font-family:system-ui;padding:2rem">Preparing invoice…</p>');
  try {
    const invoice = issue ? await api(`/api/consignments/${consignment.id}/invoices`, { method: 'POST', body: '{}' }) : await api(`/api/consignments/${consignment.id}/invoice-preview`);
    if (issue) {
      consignment.latest_invoice = { id: invoice.id, invoice_number: invoice.invoiceNumber, status: 'ISSUED', email_history: [] };
      renderDocumentActions(consignment);
    }
    renderInvoiceWindow(invoiceWindow, invoice.snapshot, invoice.invoiceNumber || 'DRAFT PREVIEW', issue, invoice.qrDataUrl);
  } catch (error) { invoiceWindow.close(); message(messageTarget, error.message); }
}

function renderInvoiceWindow(target, snapshot, invoiceNumber, printAfterLoad, qrDataUrl = null) {
  const money = value => new Intl.NumberFormat('en-IE', { style: 'currency', currency: snapshot.currency || 'EUR' }).format(value);
  const date = value => new Intl.DateTimeFormat('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }).format(new Date(value));
  const lines = snapshot.items.map((item, index) => `<tr><td>${index + 1}</td><td><strong>${escapeHtml(item.description || 'Cargo item')}</strong></td><td>${item.height_cm} × ${item.width_cm} × ${item.depth_cm}</td><td>${item.quantity}</td><td>${(Number(item.cubic_per_item) * Number(item.quantity)).toFixed(3)}</td><td>${money(item.rate_per_cubic ?? snapshot.ratePerCubic)}</td><td>${money(item.amount)}</td></tr>`).join('');
  const address = value => escapeHtml(value || '—').replace(/\n/g, '<br>');
  const pickup = { name: snapshot.customer.pickupContactName || snapshot.customer.name, address: snapshot.customer.germanAddress };
  const delivery = { name: snapshot.customer.deliveryContactName || snapshot.customer.name, address: snapshot.customer.sriLankanAddress };
  const accent = /^#[0-9a-f]{6}$/i.test(snapshot.business.accentColor || '') ? snapshot.business.accentColor : '#0D2B45';
  const accentRgb = [1, 3, 5].map(index => parseInt(accent.slice(index, index + 2), 16) / 255);
  const accentLuminance = accentRgb.map(channel => channel <= .03928 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4).reduce((sum, channel, index) => sum + channel * [.2126, .7152, .0722][index], 0);
  const accentForeground = accentLuminance > .42 ? '#182536' : '#FFFFFF';
  const accentText = accentLuminance > .55 ? '#182536' : accent;
  const logo = snapshot.business.logo ? `<img class="business-logo" src="${escapeHtml(snapshot.business.logo)}" alt="${escapeHtml(snapshot.business.name)} logo">` : `<div class="logo-fallback">${escapeHtml(snapshot.business.name).slice(0, 3).toUpperCase()}</div>`;
  const statusLabel = { UNPAID: 'UNPAID', PARTIALLY_PAID: 'PARTIALLY PAID', PAID: 'PAID' }[snapshot.paymentStatus] || 'UNPAID';
  const businessContacts = [snapshot.business.phoneGermany, snapshot.business.phoneSriLanka, snapshot.business.email, snapshot.business.website].filter(Boolean).map(escapeHtml).join(' &nbsp;•&nbsp; ');
  const registration = [snapshot.business.registrationNumber && `Registration: ${escapeHtml(snapshot.business.registrationNumber)}`, snapshot.business.vatNumber && `VAT: ${escapeHtml(snapshot.business.vatNumber)}`].filter(Boolean).join(' &nbsp;•&nbsp; ');
  const bankDetails = [snapshot.business.bankName && `<p><span>Bank</span>${escapeHtml(snapshot.business.bankName)}</p>`, snapshot.business.accountHolder && `<p><span>Account holder</span>${escapeHtml(snapshot.business.accountHolder)}</p>`, snapshot.business.iban && `<p><span>IBAN</span>${escapeHtml(snapshot.business.iban)}</p>`, snapshot.business.bic && `<p><span>BIC / SWIFT</span>${escapeHtml(snapshot.business.bic)}</p>`].filter(Boolean).join('') || '<p>Payment details are available from the business.</p>';
  target.document.open();
  target.document.write(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Invoice ${escapeHtml(invoiceNumber)}</title><style>
  .customer-reference{margin-top:18px;padding:11px 13px;border:1px solid #dce2e8;border-left:5px solid ${accent};border-radius:7px;background:#f7f9fa}.customer-reference small,.customer-reference strong{display:block}.customer-reference small{margin-bottom:4px;color:#778395;font-size:8px;font-weight:900;letter-spacing:.08em}.customer-reference strong{color:${accentText};font-size:22px}
  @page{size:A4;margin:10mm}*{box-sizing:border-box}body{margin:0;color:#182536;background:#eef1f4;font:11px Arial,sans-serif}.invoice{width:190mm;min-height:277mm;margin:18px auto;padding:12mm;background:#fff;box-shadow:0 5px 25px #1724381c}.header{display:grid;grid-template-columns:1.4fr .8fr;gap:22px;padding-bottom:18px;border-bottom:1px solid #d9e0e6}.brand-wrap{display:flex;gap:13px;align-items:flex-start}.business-logo,.logo-fallback{width:64px;height:64px;flex:0 0 64px;object-fit:contain}.logo-fallback{display:grid;place-items:center;color:${accentForeground};background:${accent};font-weight:900;clip-path:polygon(50% 0,95% 25%,95% 75%,50% 100%,5% 75%,5% 25%)}.business-name{margin:2px 0 3px;color:${accentText};font-size:21px;font-weight:900;letter-spacing:.02em;text-transform:uppercase}.tagline{margin-bottom:7px;color:#536174;font-size:10px}.contact{color:#536174;font-size:9px;line-height:1.55}.invoice-title{text-align:right}.invoice-title h1{margin:0;color:${accentText};font-size:34px;letter-spacing:.07em}.invoice-meta{display:grid;grid-template-columns:auto auto;gap:5px 13px;justify-content:end;margin-top:9px;line-height:1.4}.invoice-meta span:nth-child(odd){color:#758092}.status{display:inline-block;margin-top:10px;padding:5px 11px;border:1px solid ${snapshot.paymentStatus === 'PAID' ? '#66b991' : snapshot.paymentStatus === 'PARTIALLY_PAID' ? '#8fb8df' : '#d5aa57'};border-radius:6px;color:${snapshot.paymentStatus === 'PAID' ? '#087443' : snapshot.paymentStatus === 'PARTIALLY_PAID' ? '#2865a1' : '#9b5900'};font-size:9px;font-weight:900}.parties{display:grid;grid-template-columns:1fr 1fr;gap:13px;margin:18px 0 12px}.party{min-height:104px;padding:12px;border:1px solid #dce2e8;border-radius:7px}.eyebrow{margin:0 0 8px;color:#087d86;font-size:9px;font-weight:900;letter-spacing:.08em}.party h2{margin:0 0 6px;font-size:14px}.party p{margin:3px 0;color:#4f5d70;line-height:1.35}.shipment-strip{display:grid;grid-template-columns:1.25fr 1fr .7fr .9fr;margin-bottom:15px;border:1px solid #dce2e8;border-radius:7px;background:#f7f9fa}.shipment-strip div{padding:9px 11px;border-right:1px solid #dce2e8}.shipment-strip div:last-child{border:0}.shipment-strip small,.shipment-strip strong{display:block}.shipment-strip small{margin-bottom:3px;color:#778395;font-size:8px;text-transform:uppercase}.items{width:100%;border-collapse:collapse}.items th{padding:8px 6px;color:${accentForeground};background:${accent};font-size:8px;text-align:left;text-transform:uppercase}.items td{padding:8px 6px;border-bottom:1px solid #e1e6eb}.items tbody tr:nth-child(even){background:#f7f9fa}.items th:nth-child(n+3),.items td:nth-child(n+3){text-align:right}.bottom{display:grid;grid-template-columns:1fr .92fr;gap:22px;margin-top:18px}.bottom h3{margin:0 0 7px;color:#087d86;font-size:10px;letter-spacing:.07em}.notes p,.bank p{margin:4px 0;color:#526074;line-height:1.45}.bank{margin-top:15px}.bank p span{display:inline-block;width:86px;color:#758092}.summary{overflow:hidden;border:1px solid #d8dfe6;border-radius:7px}.summary div{display:flex;justify-content:space-between;padding:8px 11px;border-bottom:1px solid #e1e6eb}.summary .balance{padding:11px;color:${accentForeground};border:0;background:${accent};font-size:15px}.qr{display:flex;align-items:center;justify-content:flex-end;gap:8px;margin-top:12px;color:#536174;font-size:9px}.qr img{width:65px;height:65px}.preview-note{margin-top:12px;color:#8490a0;text-align:right}.footer{display:flex;justify-content:space-between;gap:15px;margin-top:22px;padding-top:9px;border-top:1px solid #dce2e8;color:#697688;font-size:8px}.footer span:last-child{text-align:right}@media print{html,body,.invoice,.invoice *{-webkit-print-color-adjust:exact!important;print-color-adjust:exact!important}body{background:#fff}.invoice{width:auto;min-height:auto;margin:0;padding:0;box-shadow:none}}@media(max-width:760px){.invoice{width:100%;min-height:100vh;margin:0;padding:20px}.header,.parties,.bottom{grid-template-columns:1fr}.invoice-title{text-align:left}.invoice-meta{justify-content:start}.shipment-strip{grid-template-columns:1fr 1fr}.items{font-size:9px}}
  .qr-label-sheet{display:grid;grid-template-columns:repeat(3,1fr);grid-template-rows:repeat(3,1fr);gap:4mm;width:190mm;min-height:277mm;margin:18px auto;padding:5mm;background:#fff;box-shadow:0 5px 25px #1724381c}.qr-label{display:flex;min-width:0;align-items:center;justify-content:center;flex-direction:column;padding:5mm 4mm;border:1px solid #d6d6d6;border-radius:3mm;text-align:center;break-inside:avoid}.qr-label-brand{margin-bottom:4mm;color:#111;font-size:11px;letter-spacing:.02em;text-transform:uppercase}.qr-label img{width:34mm;height:34mm;object-fit:contain}.qr-label-reference{margin-top:3mm;color:#050505;font-size:24px;line-height:1}.qr-label-number{margin-top:3mm;color:#111;font-size:13px;line-height:1}@media print{.qr-label-sheet,.qr-label-sheet *{-webkit-print-color-adjust:exact!important;print-color-adjust:exact!important}.qr-label-sheet{break-before:page;page-break-before:always;margin:0;box-shadow:none}}
  </style></head><body><main class="invoice"><header class="header"><div class="brand-wrap">${logo}<div><div class="business-name">${escapeHtml(snapshot.business.name)}</div><div class="tagline">${escapeHtml(snapshot.business.tagline)}</div><div class="contact">${businessContacts}<br>${[snapshot.business.germanAddress, snapshot.business.sriLankanAddress].filter(Boolean).map(escapeHtml).join(' &nbsp;•&nbsp; ')}${registration ? `<br>${registration}` : ''}</div></div></div><div class="invoice-title"><h1>INVOICE</h1><div class="invoice-meta"><span>Invoice No.</span><strong>${escapeHtml(invoiceNumber)}</strong><span>Issue Date</span><strong>${date(snapshot.issuedDate)}</strong><span>Due Date</span><strong>${date(snapshot.dueDate)}</strong></div><span class="status">${statusLabel}</span></div></header><section class="parties"><div class="party"><p class="eyebrow">BILL TO</p><h2>${escapeHtml(pickup.name)}</h2><p>${address(pickup.address)}</p><p>${escapeHtml(snapshot.customer.phoneGermany || '')}</p></div><div class="party"><p class="eyebrow">SHIP TO</p><h2>${escapeHtml(delivery.name)}</h2><p>${address(delivery.address)}</p><p>${escapeHtml(snapshot.customer.phoneSriLanka || '')}</p></div></section><section class="shipment-strip"><div><small>Route</small><strong>Germany → Sri Lanka</strong></div><div><small>Shipment</small><strong>${escapeHtml(snapshot.shipment.name)}</strong></div><div><small>Currency</small><strong>${escapeHtml(snapshot.currency)}</strong></div><div><small>Prepared By</small><strong>${escapeHtml(snapshot.business.contactName)}</strong></div></section><table class="items"><thead><tr><th>#</th><th>Description</th><th>Dimensions (cm)</th><th>Qty</th><th>Volume (m³)</th><th>Rate</th><th>Amount</th></tr></thead><tbody>${lines}</tbody></table><section class="bottom"><div><div class="notes"><h3>NOTES</h3><p>Thank you for choosing ${escapeHtml(snapshot.business.name)}. Please quote invoice <strong>${escapeHtml(invoiceNumber)}</strong> with your payment.</p><p>Payment terms: ${escapeHtml(snapshot.paymentTerms)}.</p></div><div class="bank"><h3>PAYMENT DETAILS</h3>${bankDetails}</div></div><div><section class="summary"><div><span>Subtotal</span><strong>${money(snapshot.itemsTotal)}</strong></div><div><span>Delivery charge</span><strong>${money(snapshot.deliveryCharge)}</strong></div><div><span>Discount</span><strong>−${money(snapshot.discount || 0)}</strong></div><div><span>Tax</span><strong>${money(0)}</strong></div><div><span>Total</span><strong>${money(snapshot.finalTotal)}</strong></div><div><span>Amount paid</span><strong>${money(snapshot.amountPaid || 0)}</strong></div><div class="balance"><span>BALANCE DUE</span><strong>${money(snapshot.balanceDue ?? snapshot.finalTotal)}</strong></div></section></div></section><footer class="footer"><span>${escapeHtml(snapshot.business.name)}${businessContacts ? ` &nbsp;•&nbsp; ${businessContacts}` : ''}</span><span>Page 1 of 1</span></footer></main>${printAfterLoad ? '<script>window.onload=()=>window.print()</script>' : ''}</body></html>`);
  target.document.close();
  const referenceBox = target.document.createElement('section');
  referenceBox.className = 'customer-reference';
  referenceBox.innerHTML = `<small>CUSTOMER REFERENCE</small><strong>${escapeHtml(snapshot.customer.reference || '—')}</strong>`;
  target.document.querySelector('.parties').before(referenceBox);
  const customerId = target.document.createElement('p');
  customerId.innerHTML = `<strong>Customer ID:</strong> ${escapeHtml(snapshot.customer.identity || '—')}`;
  target.document.querySelector('.party h2').after(customerId);
}

function landing() {
  window.clearInterval(trackingStatusRefreshTimer);
  window.clearInterval(deliveryStatusRefreshTimer);
  app.replaceChildren();
  document.title = 'Container Desk · Cargo operations';
  window.renderLanding({ onSignIn: () => { window.location.hash = 'login'; } });
}

window.addEventListener('hashchange', () => {
  if (window.location.hash === '#login') login();
  else landing();
});

if (window.location.hash === '#login') login();
else landing();
