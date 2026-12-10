/**
 * Frontend UI/UX Audit Regression Unit & SSR DOM Tests
 * Verifies design tokens, compiled production CSS, body scroll lock, modal hierarchy,
 * half-day attendance status UI logic, and responsive component attributes without requiring Chromium.
 */
process.env.NODE_ENV = 'test';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const Module = require('module');

const repoRoot = path.resolve(__dirname, '../..');
const frontendRoot = path.join(repoRoot, 'zalo-miniapp-frontend');
const frontendNodeModules = path.join(frontendRoot, 'node_modules');
const esbuild = require(require.resolve('esbuild', { paths: [frontendNodeModules] }));
const React = require(require.resolve('react', { paths: [frontendNodeModules] }));
const ReactDOMServer = require(require.resolve('react-dom/server', { paths: [frontendNodeModules] }));
const ReactDOM = require(require.resolve('react-dom', { paths: [frontendNodeModules] }));
const ReactDOMShim = Object.assign({}, ReactDOM, {
  createPortal: (node) => node
});

function loadFrontendModule(relPath, extraGlobals = {}) {
  const absPath = path.join(frontendRoot, relPath);
  const res = esbuild.buildSync({
    entryPoints: [absPath],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    write: false,
    logLevel: 'silent',
    define: {
      'import.meta.env': JSON.stringify({ DEV: false, PROD: true })
    },
    loader: {
      '.png': 'dataurl',
      '.jpg': 'dataurl',
      '.svg': 'dataurl',
      '.webp': 'dataurl',
      '.css': 'empty',
      '.scss': 'empty'
    },
    external: ['react', 'react-dom', 'react/jsx-runtime', 'lucide-react', 'zmp-sdk', 'zmp-ui'],
    nodePaths: [frontendNodeModules]
  });

  const code = res.outputFiles[0].text;
  const mod = { exports: {} };
  const frontendRequire = (id) => {
    if (id === 'react') return React;
    if (id === 'react/jsx-runtime') return require(require.resolve('react/jsx-runtime', { paths: [frontendNodeModules] }));
    if (id === 'react-dom') return ReactDOMShim;
    if (id === 'zmp-sdk' || id === 'zmp-sdk/apis') {
      return {
        getSystemInfo: () => ({ platform: 'android', zaloTheme: 'light' }),
        onThemeChange: () => {},
        offThemeChange: () => {}
      };
    }
    return require(require.resolve(id, { paths: [frontendNodeModules, path.dirname(absPath)] }));
  };

  const sandbox = {
    module: mod,
    exports: mod.exports,
    require: frontendRequire,
    __filename: absPath,
    __dirname: path.dirname(absPath),
    process,
    console,
    Buffer,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URL,
    ...extraGlobals
  };
  vm.runInNewContext(code, sandbox, { filename: absPath });
  return mod.exports;
}

function setupMockDom({ innerWidth = 1024, clientWidth = 1009, scrollY = 240 } = {}) {
  const attrs = new Map();
  const bodyStyles = {};
  const rootStyles = new Map();
  const rootClasses = new Set();
  const bodyClasses = new Set();
  const scrollCalls = [];

  const rootEl = {
    clientWidth,
    style: {
      setProperty: (k, v) => rootStyles.set(k, v),
      removeProperty: (k) => rootStyles.delete(k),
      getPropertyValue: (k) => rootStyles.get(k) || ''
    },
    classList: {
      add: (c) => rootClasses.add(c),
      remove: (c) => rootClasses.delete(c),
      contains: (c) => rootClasses.has(c)
    }
  };

  const childNodes = [
    { id: 'root', getAttribute: (k) => attrs.get(k) ?? null, setAttribute: (k, v) => attrs.set(k, v), removeAttribute: (k) => attrs.delete(k), hasAttribute: (k) => attrs.has(k), inert: false },
    { id: 'modal-portal', getAttribute: () => 'true', dataset: { modalRoot: 'true' } }
  ];

  const doc = {
    documentElement: rootEl,
    body: {
      style: bodyStyles,
      classList: {
        add: (c) => bodyClasses.add(c),
        remove: (c) => bodyClasses.delete(c),
        contains: (c) => bodyClasses.has(c)
      },
      children: childNodes
    },
    getElementById: (id) => childNodes.find((n) => n.id === id) || null,
    activeElement: null,
    addEventListener: () => {},
    removeEventListener: () => {}
  };

  const win = {
    innerWidth,
    innerHeight: 800,
    scrollY,
    pageYOffset: scrollY,
    location: { href: 'http://localhost:5173/', pathname: '/', search: '', hash: '' },
    navigator: { userAgent: 'Mozilla/5.0 SedincoTest/1.0' },
    scrollTo: (opts) => scrollCalls.push(opts),
    requestAnimationFrame: (cb) => {
      cb();
      return 1;
    },
    cancelAnimationFrame: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    matchMedia: () => ({ matches: innerWidth < 768, addEventListener: () => {}, removeEventListener: () => {} }),
    localStorage: {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {}
    }
  };

  const storage = new Map();
  const localStorageMock = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k)
  };

  return { doc, win, localStorageMock, rootStyles, bodyStyles, bodyClasses, scrollCalls, childNodes };
}

const results = [];
async function runCase(id, name, fn) {
  try {
    await fn();
    results.push({ id, name, status: 'PASS' });
  } catch (err) {
    results.push({ id, name, status: 'FAIL', error: err?.stack || err?.message || String(err) });
  }
}

(async () => {
  await runCase('FE-CSS-01', 'Tokens, viewport meta & compiled CSS pass typography, zoom & dark QR rules', () => {
    const indexHtml = fs.readFileSync(path.join(frontendRoot, 'index.html'), 'utf8');
    assert(!/maximum-scale=1|user-scalable=no/i.test(indexHtml), 'Viewport meta must allow user zoom');
    assert(indexHtml.includes('viewport-fit=cover'), 'Viewport meta must preserve viewport-fit=cover');

    const twConfig = fs.readFileSync(path.join(frontendRoot, 'tailwind.config.js'), 'utf8');
    assert(twConfig.includes('#FFE4E6'), 'sedinco-crimson-tint should align with #FFE4E6');

    const tokensCss = fs.readFileSync(path.join(frontendRoot, 'src/css/layout-tokens.css'), 'utf8');
    assert(tokensCss.includes('--font-body: 1rem'), '--font-body should be 1rem (16px)');
    assert(tokensCss.includes('--font-secondary: 0.875rem'), '--font-secondary should be 0.875rem (14px)');
    assert(tokensCss.includes('--z-nested-modal: 80'), '--z-nested-modal should be 80');
    assert(tokensCss.includes('--z-confirm: 85'), '--z-confirm should be 85');
    assert(tokensCss.includes('--z-toast: 95'), '--z-toast should be 95');
    assert(tokensCss.includes('--surface-base: #F4F5F6'), '--surface-base token should align with ZaUI #F4F5F6 neutral canvas');

    const shellSrc = fs.readFileSync(path.join(frontendRoot, 'src/components/layout/UniversalAppShell.jsx'), 'utf8');
    assert(shellSrc.includes('bg-[#F4F5F6]'), 'UniversalAppShell uses ZaUI #F4F5F6 canvas');
    assert(shellSrc.includes('--zaui-safe-area-inset-bottom'), 'UniversalAppShell honors --zaui-safe-area-inset-bottom');
    assert(!/className="[^"]*truncate/.test(shellSrc), 'UniversalAppShell must not truncate header/bottom-nav labels');

    const assetsDir = path.join(frontendRoot, 'www/assets');
    const cssFiles = fs.existsSync(assetsDir)
      ? fs.readdirSync(assetsDir).filter((f) => f.startsWith('index-') && f.endsWith('.css'))
      : [];
    let compiledCss = '';
    if (cssFiles.length > 0) {
      compiledCss = fs.readFileSync(path.join(assetsDir, cssFiles[0]), 'utf8');
    } else {
      const sass = require(require.resolve('sass', { paths: [frontendNodeModules] }));
      compiledCss = sass.compile(path.join(frontendRoot, 'src/css/app.scss')).css;
    }
    assert(compiledCss.includes('overflow-x:clip') || compiledCss.includes('overflow-x: clip'), 'Compiled CSS must include overflow-x: clip');
    assert(compiledCss.includes('fade-in-backdrop'), 'Compiled CSS must include fade-in-backdrop keyframe');
    assert(compiledCss.includes('--modal-scrollbar-comp'), 'Compiled CSS must compensate scrollbar width on body-modal-open');
    assert(compiledCss.includes('.qr-preserve-light'), 'Compiled CSS must exclude .qr-preserve-light from dark overrides');
  });

  await runCase('FE-LOCK-01', 'Scroll lock compensates scrollbar width, restores instant scroll, and caps z-index below toast', () => {
    const dom = setupMockDom({ innerWidth: 1024, clientWidth: 1009, scrollY: 315 });
    const hookMod = loadFrontendModule('src/hooks/useLockBodyScroll.js', {
      document: dom.doc,
      window: dom.win
    });
    assert.strictEqual(typeof hookMod.getActiveModalCount, 'function');
    assert.strictEqual(hookMod.getActiveModalCount(), 0);

    // Run effect synchronously via lightweight React hook harness using React.useEffect capture?
    // Verify exported z-index monotonic math & DOM lock state via real react-dom render or source + runtime test
    const hookSrc = fs.readFileSync(path.join(frontendRoot, 'src/hooks/useLockBodyScroll.js'), 'utf8');
    assert(hookSrc.includes('--modal-scrollbar-comp'), 'useLockBodyScroll sets --modal-scrollbar-comp');
    assert(hookSrc.includes('behavior: "instant"'), 'useLockBodyScroll restores scroll instantly without smooth drift');
    assert(hookSrc.includes('Math.min(92, Math.max(baseZIndex, 70 + stackIndex * 5))'), 'useModalStack keeps stacked modals <= 92 (below z-toast 95)');
  });

  await runCase('FE-MODAL-01', 'AppModal, FullScreenSheet, ConfirmDialog & NotificationCenterPanel render accessible markup without layout jump classes', () => {
    const dom = setupMockDom();
    const globals = { document: dom.doc, window: dom.win, localStorage: dom.localStorageMock };
    const { ThemeProvider } = loadFrontendModule('src/context/ThemeContext.jsx', globals);
    const AppModal = loadFrontendModule('src/components/ui/AppModal.jsx', globals).default;
    const FullScreenSheet = loadFrontendModule('src/components/overlays/FullScreenSheet.jsx', globals).default;
    const ConfirmDialog = loadFrontendModule('src/components/ConfirmDialog.jsx', globals).default;
    const NotificationCenterPanel = loadFrontendModule('src/components/NotificationCenterPanel.jsx', globals).default;

    const modalHtml = ReactDOMServer.renderToStaticMarkup(
      React.createElement(
        ThemeProvider,
        null,
        React.createElement(
          AppModal,
          { open: true, onClose: () => {}, title: 'Test Modal' },
          React.createElement('div', null, 'Body')
        )
      )
    );
    assert(modalHtml.includes('animate-fade-in-backdrop'), 'AppModal backdrop must use animate-fade-in-backdrop');
    assert(!modalHtml.includes('transition-all'), 'AppModal panel must not use transition-all');
    assert(modalHtml.includes('tabindex="-1"') || modalHtml.includes('tabIndex="-1"'), 'AppModal dialog panel must accept programmatic focus');

    const sheetHtml = ReactDOMServer.renderToStaticMarkup(
      React.createElement(
        ThemeProvider,
        null,
        React.createElement(
          FullScreenSheet,
          { open: true, onClose: () => {}, title: 'Sheet Title' },
          React.createElement('div', null, 'Content')
        )
      )
    );
    assert(!sheetHtml.includes('paddingTop:calc') && !sheetHtml.includes('padding-top:calc(var(--zalo-safe-top)'), 'FullScreenSheet must not apply inline safe-area padding styles overriding responsive classes');

    const confirmHtml = ReactDOMServer.renderToStaticMarkup(
      React.createElement(
        ThemeProvider,
        null,
        React.createElement(ConfirmDialog, {
          open: true,
          nested: true,
          title: 'Xác nhận',
          message: 'Tiếp tục thao tác?'
        })
      )
    );
    assert(
      confirmHtml.includes('Tiếp tục thao tác?') &&
        confirmHtml.includes('items-center justify-center p-3 sm:p-4') &&
        confirmHtml.includes('rounded-2xl sm:rounded-3xl'),
      'ConfirmDialog renders centered inside AppModal dialog wrapper'
    );

    const notifHtml = ReactDOMServer.renderToStaticMarkup(
      React.createElement(
        ThemeProvider,
        null,
        React.createElement(NotificationCenterPanel, {
          open: true,
          onClose: () => {},
          onMarkAllRead: () => {},
          mode: 'worker',
          filter: 'all',
          notifications: [
            {
              id: 1,
              type: 'PASSWORD_CHANGE_REMINDER',
              category: 'security',
              title: 'Nhắc nhở bảo mật: Đổi mật khẩu mặc định',
              message: 'Bạn đang dùng mật khẩu mặc định ban đầu. Bấm vào đây để đổi sang mật khẩu dễ nhớ của riêng bạn.',
              is_read: 0
            }
          ],
          unreadCount: 1,
          totalCount: 1
        })
      )
    );
    const popoverMatch = notifHtml.match(/data-testid="notification-popover"[^>]*>/);
    assert(popoverMatch, 'NotificationCenterPanel renders data-testid="notification-popover"');
    assert(!/style="[^"]*bottom:/i.test(popoverMatch[0]), 'NotificationCenterPanel card must not inline-style bottom');
    assert(!popoverMatch[0].includes('[bottom:calc('), 'NotificationCenterPanel must not anchor mobile bottom (no layout drop)');
    assert(!popoverMatch[0].includes('sm:h-[520px]') && !popoverMatch[0].includes('min-h-[420px]'), 'NotificationCenterPanel uses fluid ZaUI height (no giant empty whitespace)');
    assert(
      popoverMatch[0].includes('notification-center-panel') &&
        popoverMatch[0].includes('bottom-auto') &&
        popoverMatch[0].includes('min-h-[180px]') &&
        popoverMatch[0].includes('md:w-[420px]') &&
        popoverMatch[0].includes('md:min-h-[200px]'),
      'NotificationCenterPanel enforces ZaUI top-anchored fluid geometry on both mobile & desktop'
    );
    assert(
      notifHtml.includes('data-notif-tier="header"') &&
        notifHtml.includes('data-notif-tier="tabs"') &&
        notifHtml.includes('data-notif-tier="list"') &&
        notifHtml.includes('notification-scroll-area') &&
        notifHtml.includes('[scrollbar-gutter:stable]'),
      'NotificationCenterPanel uses 3-tier ZaUI layout & stable scrollbar gutter'
    );
    assert(!notifHtml.includes('truncate') && !notifHtml.includes('Đã xem tất cả'), 'NotificationCenterPanel eliminates all truncated status strings');
    assert(
      notifHtml.includes('Thông báo') &&
        notifHtml.includes('Tất cả') &&
        notifHtml.includes('Chưa đọc') &&
        notifHtml.includes('Đọc tất cả') &&
        notifHtml.includes('whitespace-normal break-words') &&
        notifHtml.includes('Nhắc nhở bảo mật: Đổi mật khẩu mặc định'),
      'NotificationCenterPanel renders concise ZaUI controls & V73 password reminder card without truncation'
    );
    assert(notifHtml.includes('animate-fade-in-backdrop'), 'NotificationCenterPanel uses non-jumping backdrop fade');

    const emptyUnreadHtml = ReactDOMServer.renderToStaticMarkup(
      React.createElement(
        ThemeProvider,
        null,
        React.createElement(NotificationCenterPanel, {
          open: true,
          onClose: () => {},
          onMarkAllRead: () => {},
          mode: 'desktop',
          filter: 'unread',
          notifications: [],
          unreadCount: 0,
          readCount: 5,
          totalCount: 5
        })
      )
    );
    const emptyPopoverMatch = emptyUnreadHtml.match(/data-testid="notification-popover"[^>]*>/);
    assert(emptyPopoverMatch, 'Unread empty state still renders notification-popover');
    assert.strictEqual(
      emptyPopoverMatch[0],
      popoverMatch[0],
      'NotificationCenterPanel container classes must stay 100% invariant between populated "Tất cả" and empty "Chưa đọc"'
    );
    assert(
      emptyUnreadHtml.includes('data-testid="notif-mark-all-read-btn"') &&
        emptyUnreadHtml.includes('invisible pointer-events-none'),
      'Mark-all-read slot remains statically mounted & invisible at unreadCount=0 so tab bar never shifts'
    );
    assert(
      emptyUnreadHtml.includes('data-testid="notif-empty-state"') &&
        emptyUnreadHtml.includes('py-8 px-6') &&
        emptyUnreadHtml.includes('Không có thông báo chưa đọc'),
      'Empty "Chưa đọc" state uses compact py-8 ZaUI layout with concise copy'
    );
  });

  await runCase('FE-COMP-01', 'CompanyLogo compact, AppButton cobalt dark mode, BankBrandLogo qr-preserve-light & PayslipActionFooter responsive', () => {
    const dom = setupMockDom();
    const globals = { document: dom.doc, window: dom.win, localStorage: dom.localStorageMock };
    const { ThemeProvider } = loadFrontendModule('src/context/ThemeContext.jsx', globals);
    const CompanyLogo = loadFrontendModule('src/components/CompanyLogo.jsx', globals).default;
    const AppButton = loadFrontendModule('src/components/ui/AppButton.jsx', globals).default;
    const { BankBrandLogo } = loadFrontendModule('src/components/BankPickerDropdown.jsx', globals);
    const PayslipActionFooter = loadFrontendModule('src/components/PayslipActionFooter.jsx', globals).default;

    const logoHtml = ReactDOMServer.renderToStaticMarkup(
      React.createElement(CompanyLogo, { size: 'compact', iconOnly: true })
    );
    assert(logoHtml.includes('w-9 h-9'), 'CompanyLogo size="compact" must render compact 36/40px badge instead of default 64px');

    const cobaltHtml = ReactDOMServer.renderToStaticMarkup(
      React.createElement(
        ThemeProvider,
        null,
        React.createElement(AppButton, { variant: 'cobalt', size: 'compact' }, 'Chuyển khoản')
      )
    );
    assert(cobaltHtml.includes('dark:bg-blue-600'), 'AppButton cobalt variant keeps cobalt palette in dark mode');
    assert(cobaltHtml.includes('min-h-[44px]') && cobaltHtml.includes('text-xs'), 'Compact AppButton enforces 44px touch target & >=12px text');

    const bankLogoHtml = ReactDOMServer.renderToStaticMarkup(
      React.createElement(BankBrandLogo, {
        bank: { code: 'VCB', shortName: 'Vietcombank', bin: '970436' }
      })
    );
    assert(bankLogoHtml.includes('qr-preserve-light') && bankLogoHtml.includes('dark:bg-white'), 'BankBrandLogo preserves crisp white backdrop in dark mode');

    const footerHtml = ReactDOMServer.renderToStaticMarkup(
      React.createElement(
        ThemeProvider,
        null,
        React.createElement(PayslipActionFooter, {
          isAdminOrAccountant: true,
          canManagePayment: true,
          canSendReport: true,
          onOpenTransfer: () => {},
          onSendReport: () => {},
          item: { ma_nv: 'NV001', thang: 11, nam: 2026 }
        })
      )
    );
    assert(footerHtml.includes('flex-wrap sm:flex-nowrap'), 'PayslipActionFooter allows narrow-viewport wrapping');
    assert(footerHtml.includes('dark:bg-blue-600'), 'PayslipActionFooter transfer CTA uses cobalt variant instead of dark:bg-rose-600 primary');
  });

  await runCase('FE-MASCOT-01', 'SedincoMascot, OneTouchCheckIn & viLabels handle full P, half-day P, KP_HALF & KL accurately', () => {
    const dom = setupMockDom();
    const globals = { document: dom.doc, window: dom.win, localStorage: dom.localStorageMock };
    const { ThemeProvider } = loadFrontendModule('src/context/ThemeContext.jsx', globals);
    const { getAttendanceAnimationState } = loadFrontendModule('src/components/ui/SedincoMascot.jsx', globals);
    const { getAttendanceStatusInfo } = loadFrontendModule('src/utils/viLabels.js', globals);
    const OneTouchCheckIn = loadFrontendModule('src/components/OneTouchCheckIn.jsx', globals).default;

    assert.strictEqual(
      getAttendanceAnimationState({ todayEffective: { effective_code: 'P', work_credit: 1 } }),
      'completed'
    );
    assert.strictEqual(
      getAttendanceAnimationState({ todayEffective: { effective_code: 'P', work_credit: 0.5 }, todayRecord: null }),
      'ready'
    );
    assert.strictEqual(
      getAttendanceAnimationState({
        todayEffective: { effective_code: 'P', work_credit: 0.5 },
        todayRecord: { check_in_time: '08:00:00' }
      }),
      'working'
    );
    assert.strictEqual(
      getAttendanceAnimationState({
        todayEffective: { effective_code: 'KP_HALF', work_credit: 0.5 },
        todayRecord: { check_in_time: '08:00:00', check_out_time: '12:00:00' }
      }),
      'completed'
    );
    assert.strictEqual(
      getAttendanceAnimationState({ todayEffective: { effective_code: 'KP' }, todayRecord: null }),
      'ready'
    );

    assert.strictEqual(getAttendanceStatusInfo('KL').label, 'Nghỉ không lương');
    assert.strictEqual(getAttendanceStatusInfo('KP_HALF').label, 'Nghỉ không lương nửa ngày');
    assert.strictEqual(getAttendanceStatusInfo('KP_HALF').credit, 0.5);

    const halfDayCheckInHtml = ReactDOMServer.renderToStaticMarkup(
      React.createElement(
        ThemeProvider,
        null,
        React.createElement(OneTouchCheckIn, {
          currentUser: { ma_nv: 'NV001', ho_ten: 'Nguyễn Văn A' },
          todayEffective: { effective_code: 'P', work_credit: 0.5, is_admin_adjusted: true }
        })
      )
    );
    assert(halfDayCheckInHtml.includes('nửa ngày (0,5 công)'), 'OneTouchCheckIn explains half-day P leave clearly');
    assert(halfDayCheckInHtml.includes('data-testid="btn-checkin"'), 'OneTouchCheckIn keeps Check-In enabled for remaining half shift');
    assert(!halfDayCheckInHtml.includes('nghỉ phép có lương (1 công)'), 'Half-day P leave must not falsely say 1 công / locked');

    const kpHalfCheckInHtml = ReactDOMServer.renderToStaticMarkup(
      React.createElement(
        ThemeProvider,
        null,
        React.createElement(OneTouchCheckIn, {
          currentUser: { ma_nv: 'NV001', ho_ten: 'Nguyễn Văn A' },
          todayEffective: { effective_code: 'KP_HALF', work_credit: 0.5, is_admin_adjusted: true }
        })
      )
    );
    assert(kpHalfCheckInHtml.includes('không lương nửa ngày') && kpHalfCheckInHtml.includes('data-testid="btn-checkin"'), 'OneTouchCheckIn keeps Check-In enabled for KP_HALF');
  });

  await runCase('FE-DESKTOP-01', 'Admin/Accountant state stability, picker overflow & form target contracts hold', () => {
    const dashSrc = fs.readFileSync(path.join(frontendRoot, 'src/views/desktop/DesktopDashboard.jsx'), 'utf8');
    assert(!dashSrc.includes('key={`employees-${refreshTick}`}'), 'EmployeeManagementTab must not remount on refreshTick');
    assert(!dashSrc.includes('key={`matrix-${selectedMonth}-${selectedYear}-${refreshTick}`}'), 'AttendanceMatrixTable must not remount on refreshTick');
    assert(!dashSrc.includes('key={`payroll-${selectedMonth}-${selectedYear}-${refreshTick}`}'), 'PayrollGridTable must not remount on refreshTick');
    assert(!dashSrc.includes('key={`acc-history-${refreshTick}`}'), 'WorkerHistoryTab must not remount on refreshTick');
    assert(dashSrc.includes('matchMedia("(max-width: 767px)")'), 'DesktopDashboard syncs mobile settings sheet via matchMedia');

    const matrixSrc = fs.readFileSync(path.join(frontendRoot, 'src/components/AttendanceMatrixTable.jsx'), 'utf8');
    assert(!/shadow-\[0_4px_20px_-2px_rgba\(15,23,42,0\.06\)\]\s+overflow-hidden/.test(matrixSrc), 'AttendanceMatrixTable outer wrapper must not overflow-hidden MonthYearPicker');
    assert(matrixSrc.includes('refreshSignal = 0'), 'AttendanceMatrixTable supports incremental refreshSignal');

    const payrollSrc = fs.readFileSync(path.join(frontendRoot, 'src/components/PayrollGridTable.jsx'), 'utf8');
    assert(!/shadow-\[0_4px_20px_-2px_rgba\(15,23,42,0\.06\)\]\s+overflow-hidden/.test(payrollSrc), 'PayrollGridTable outer wrapper must not overflow-hidden MonthYearPicker');
    assert(payrollSrc.includes('refreshSignal = 0'), 'PayrollGridTable supports incremental refreshSignal');

    const settingsSrc = fs.readFileSync(path.join(frontendRoot, 'src/views/desktop/CompanySettingsTab.jsx'), 'utf8');
    assert(settingsSrc.includes('qr-preserve-light') && settingsSrc.includes('dark:bg-white'), 'CompanySettingsTab dynamic attendance QR preserves light backdrop in dark mode');
    assert(settingsSrc.includes('min-h-[44px]'), 'CompanySettingsTab enforces 44px controls');

    const holidaysSrc = fs.readFileSync(path.join(frontendRoot, 'src/views/desktop/HolidaysTab.jsx'), 'utf8');
    assert(holidaysSrc.includes('text-base sm:text-[14px]') && holidaysSrc.includes('min-h-[44px]'), 'HolidaysTab inputs enforce >=16px mobile text & 44px height');
  });

  await runCase('FE-V75-01', 'V75 uses direct GPS/Wi-Fi attendance without expiring tokens and removes all shared-device popups', () => {
    const adapterSrc = fs.readFileSync(path.join(frontendRoot, 'src/adapters/zmp/realSdkAdapter.js'), 'utf8');
    assert(
      adapterSrc.includes('navigator.geolocation.getCurrentPosition') && !adapterSrc.includes('zmp_token_only'),
      'realSdkAdapter must acquire direct device coordinates without zmp_token_only short-circuit'
    );

    const locSvcSrc = fs.readFileSync(path.join(frontendRoot, 'src/services/zalo-location.service.js'), 'utf8');
    assert(
      locSvcSrc.includes('acquireDirectDeviceGps') && !locSvcSrc.includes('locationToken:'),
      'zalo-location.service must expose acquireDirectDeviceGps without token fields'
    );

    const companyTabSrc = fs.readFileSync(path.join(frontendRoot, 'src/views/desktop/CompanySettingsTab.jsx'), 'utf8');
    assert(
      companyTabSrc.includes('acquireDirectDeviceGps'),
      'CompanySettingsTab must acquire Admin branch GPS via direct GPS helper'
    );

    const attServiceSrc = fs.readFileSync(path.join(frontendRoot, 'src/services/attendance.service.js'), 'utf8');
    assert(
      !attServiceSrc.includes('zalo_location_token') &&
        !attServiceSrc.includes('location_proof_token') &&
        !attServiceSrc.includes('ZALO_LOCATION_TOKEN_EXPIRED') &&
        !attServiceSrc.includes('silentResolveZaloToken'),
      'attendance.service.js must use direct GPS + Wi-Fi without rotating/expiring Zalo location tokens'
    );

    const { extractAttendanceErrorInfo } = loadFrontendModule('src/services/attendance.service.js');
    const parsedErr = extractAttendanceErrorInfo({
      status: 400,
      message: 'Wrapped message',
      data: { code: 'OUT_OF_GEOFENCE', message: 'Ngoài phạm vi GPS công ty' }
    });
    assert.strictEqual(parsedErr.code, 'OUT_OF_GEOFENCE');
    assert.strictEqual(parsedErr.message, 'Ngoài phạm vi GPS công ty');

    const pagesSrc = fs.readFileSync(path.join(frontendRoot, 'src/pages/index.jsx'), 'utf8');
    const oneTouchSrc = fs.readFileSync(path.join(frontendRoot, 'src/components/OneTouchCheckIn.jsx'), 'utf8');
    const workerDashSrc = fs.readFileSync(path.join(frontendRoot, 'src/views/worker/WorkerDashboard.jsx'), 'utf8');
    const useAuthSrc = fs.readFileSync(path.join(frontendRoot, 'src/hooks/useAuth.js'), 'utf8');
    assert(
      !pagesSrc.includes('soft-device-warning-modal') &&
        !oneTouchSrc.includes('onDeviceWarning') &&
        !workerDashSrc.includes('onDeviceWarning') &&
        !useAuthSrc.includes('deviceWarning'),
      'All shared-device warning popups/handlers must be completely removed from employee UI'
    );
    assert(
      oneTouchSrc.includes('isSubmittingRef') &&
        oneTouchSrc.includes('activeFlightIdRef') &&
        oneTouchSrc.includes('disabled={isActionBusy}'),
      'OneTouchCheckIn preserves single-flight submit mutex and retry lock'
    );
  });

  await runCase('FE-V75.1-REMINDER-01', 'V75.1 TC1-TC4: Clean check-in view & tab-aware FloatingAttendanceReminder pill', () => {
    const engine = loadFrontendModule('src/utils/attendanceAlertEngine.js');
    const PillMod = loadFrontendModule('src/components/FloatingAttendanceReminder.jsx');
    const FloatingAttendanceReminder = PillMod.default || PillMod;

    // TC1: Inline banner removed completely; FloatingAttendanceReminder strictly single-responsibility (no form/camera/check-in API)
    assert(
      !fs.existsSync(path.join(frontendRoot, 'src/components/RealtimeAttendanceAlertCard.jsx')),
      'Old inline RealtimeAttendanceAlertCard.jsx must be deleted'
    );
    const pillSrc = fs.readFileSync(path.join(frontendRoot, 'src/components/FloatingAttendanceReminder.jsx'), 'utf8');
    const oneTouchSrc = fs.readFileSync(path.join(frontendRoot, 'src/components/OneTouchCheckIn.jsx'), 'utf8');
    const workerDashSrc = fs.readFileSync(path.join(frontendRoot, 'src/views/worker/WorkerDashboard.jsx'), 'utf8');
    const desktopDashSrc = fs.readFileSync(path.join(frontendRoot, 'src/views/desktop/DesktopDashboard.jsx'), 'utf8');

    assert(
      !workerDashSrc.includes('RealtimeAttendanceAlertCard') &&
        !desktopDashSrc.includes('RealtimeAttendanceAlertCard') &&
        !oneTouchSrc.includes('RealtimeAttendanceAlertCard'),
      'Inline countdown banner must be removed from check-in & dashboards'
    );
    assert(
      !pillSrc.includes('/attendance/check-in') &&
        !pillSrc.includes('/attendance/check-out') &&
        !pillSrc.includes('executeSmartAttendanceFlow') &&
        !pillSrc.includes('<form') &&
        !pillSrc.includes('chooseImage'),
      'FloatingAttendanceReminder must ONLY navigate to attendance tab (no duplicate form, camera, or check-in submit)'
    );
    assert(
      pillSrc.includes('bottom-[calc(var(--zaui-safe-area-inset-bottom,0px)+68px)]') &&
        pillSrc.includes('clearInterval(timerId)') &&
        pillSrc.includes('server_now_ms') &&
        pillSrc.includes('whitespace-normal break-words'),
      'FloatingAttendanceReminder must use exact ZaUI bottom offset, server clock sync, clearInterval, and zero truncation'
    );
    assert(
      workerDashSrc.includes('<FloatingAttendanceReminder') &&
        workerDashSrc.includes('isOnAttendanceTab={activeTab === "checkin"}') &&
        desktopDashSrc.includes('resolvedRole === ROLES.ACCOUNTANT && Boolean(effectiveDynamicPerms?.accountant_manual_checkin)') &&
        desktopDashSrc.includes('<FloatingAttendanceReminder') &&
        desktopDashSrc.includes('isOnAttendanceTab={effectiveTab === "my_attendance" && myAttendanceSubTab === "attendance"}'),
      'Dashboards must mount FloatingAttendanceReminder with tab-aware hiding and strict role gating'
    );

    const baseTodayData = {
      date: '2026-12-10',
      attendance_enabled: true,
      excluded_admin: false,
      is_period_locked: false,
      alert_context: {
        date: '2026-12-10',
        attendance_enabled: true,
        shift_type: 'FULL_DAY',
        shift_label: 'Ca hành chính',
        sessions: [
          { key: 'MORNING', label: 'Ca sáng', start: '08:00', end: '12:00' },
          { key: 'AFTERNOON', label: 'Ca chiều', start: '13:30', end: '17:00' }
        ],
        is_sunday: false,
        is_holiday: false,
        is_period_locked: false,
        has_approved_full_leave: false,
        has_checked_in: false,
        has_checked_out: false,
        effective_code: 'NONE'
      }
    };

    const vnMs = (hh, mm, ss = 0) =>
      Date.parse(`2026-12-10T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}+07:00`);
    const worker = { role: 'worker', ma_nv: 'NV01' };
    const accOff = { role: 'accountant', dynamic_permissions: { accountant_manual_checkin: false } };
    const accOn = { role: 'accountant', dynamic_permissions: { accountant_manual_checkin: true } };
    const admin = { role: 'admin', username: 'admin' };

    // TC2: Exact 3 time milestones & Tab-aware hiding
    // Outside -5m window (07:50:00) -> hidden
    assert.strictEqual(
      engine.evaluateRealtimeAttendanceAlert({ todayData: baseTodayData, user: worker, isOnAttendanceTab: false, nowMs: vnMs(7, 50, 0) }).visible,
      false,
      'Must remain hidden earlier than 5 minutes before shift'
    );

    // Milestone 1: -4m before shift (07:56:00) -> UPCOMING pill + 1s decrement
    const up1 = engine.evaluateRealtimeAttendanceAlert({ todayData: baseTodayData, user: worker, isOnAttendanceTab: false, nowMs: vnMs(7, 56, 0) });
    assert.strictEqual(up1.visible, true);
    assert.strictEqual(up1.state, 'UPCOMING');
    assert.strictEqual(up1.dismissKey, '2026-12-10_MORNING_IN');
    assert.strictEqual(up1.message, 'Sắp vào Ca Sáng · Còn 04p 00s · Chạm để chấm công →');
    const up2 = engine.evaluateRealtimeAttendanceAlert({ todayData: baseTodayData, user: worker, isOnAttendanceTab: false, nowMs: vnMs(7, 56, 1) });
    assert.strictEqual(up2.message, 'Sắp vào Ca Sáng · Còn 03p 59s · Chạm để chấm công →');

    // Milestone 2: +10m after shift start (08:10:00, no check-in) -> LATE pill
    const late = engine.evaluateRealtimeAttendanceAlert({ todayData: baseTodayData, user: worker, isOnAttendanceTab: false, nowMs: vnMs(8, 10, 0) });
    assert.strictEqual(late.visible, true);
    assert.strictEqual(late.state, 'LATE');
    assert.strictEqual(late.dismissKey, '2026-12-10_MORNING_IN');
    assert.strictEqual(late.message, 'Bạn đang trễ 10p 00s (Ca Sáng 08:00) · Chạm để chấm công →');

    // Past +60m window (09:05:00) -> hidden (no morning spam), afternoon shift (13:26:00) -> UPCOMING Ca Chiều
    assert.strictEqual(
      engine.evaluateRealtimeAttendanceAlert({ todayData: baseTodayData, user: worker, isOnAttendanceTab: false, nowMs: vnMs(9, 5, 0) }).visible,
      false,
      'Late reminder stops after +60m'
    );
    const pmUp = engine.evaluateRealtimeAttendanceAlert({ todayData: baseTodayData, user: worker, isOnAttendanceTab: false, nowMs: vnMs(13, 26, 0) });
    assert.strictEqual(pmUp.visible, true);
    assert.strictEqual(pmUp.dismissKey, '2026-12-10_AFTERNOON_IN');
    assert.strictEqual(pmUp.message, 'Sắp vào Ca Chiều · Còn 04p 00s · Chạm để chấm công →');

    // Milestone 3: Checked in, at exact checkout time 17:00 -> CHECKOUT_DUE (0..+120m)
    const checkedInData = {
      ...baseTodayData,
      today_record: { check_in_time: '08:02:00' },
      alert_context: { ...baseTodayData.alert_context, has_checked_in: true, check_in_time: '08:02:00' }
    };
    const coDue = engine.evaluateRealtimeAttendanceAlert({ todayData: checkedInData, user: worker, isOnAttendanceTab: false, nowMs: vnMs(17, 0, 0) });
    assert.strictEqual(coDue.visible, true);
    assert.strictEqual(coDue.state, 'CHECKOUT_DUE');
    assert.strictEqual(coDue.dismissKey, '2026-12-10_AFTERNOON_OUT');
    assert.strictEqual(coDue.message, 'Đã đến giờ tan làm (17:00) · Chạm để chấm công ra →');
    assert.strictEqual(
      engine.evaluateRealtimeAttendanceAlert({ todayData: checkedInData, user: worker, isOnAttendanceTab: false, nowMs: vnMs(19, 1, 0) }).visible,
      false,
      'Checkout reminder stops after +120m'
    );

    // Tab-aware auto-hide when ALREADY on Check-in tab
    const onAttTabHtml = ReactDOMServer.renderToStaticMarkup(
      React.createElement(FloatingAttendanceReminder, {
        currentUser: worker,
        isOnAttendanceTab: true,
        initialTodayData: baseTodayData,
        initialNowMs: vnMs(8, 10, 0),
        onNavigateToAttendance: () => {}
      })
    );
    assert.strictEqual(onAttTabHtml, '', 'Pill must auto-hide when user is already on the attendance tab');

    // TC3: SessionStorage dismiss (`✕`) per shift key + auto-hide after check-in/check-out
    const memMap = new Map();
    const mockStorage = {
      getItem: (k) => (memMap.has(k) ? memMap.get(k) : null),
      setItem: (k, v) => memMap.set(k, String(v))
    };
    const htmlBeforeDismiss = ReactDOMServer.renderToStaticMarkup(
      React.createElement(FloatingAttendanceReminder, {
        currentUser: worker,
        isOnAttendanceTab: false,
        initialTodayData: baseTodayData,
        initialNowMs: vnMs(8, 10, 0),
        storage: mockStorage,
        onNavigateToAttendance: () => {}
      })
    );
    assert(htmlBeforeDismiss.includes('Bạn đang trễ 10p 00s (Ca Sáng 08:00)'), 'Renders LATE floating pill on other tabs');
    assert(htmlBeforeDismiss.includes('floating-attendance-reminder-dismiss') && !htmlBeforeDismiss.includes('truncate'), 'Includes dismiss button without text truncation');

    engine.dismissReminderForSession('2026-12-10_MORNING_IN', mockStorage);
    const htmlAfterDismiss = ReactDOMServer.renderToStaticMarkup(
      React.createElement(FloatingAttendanceReminder, {
        currentUser: worker,
        isOnAttendanceTab: false,
        initialTodayData: baseTodayData,
        initialNowMs: vnMs(8, 15, 0),
        storage: mockStorage,
        onNavigateToAttendance: () => {}
      })
    );
    assert.strictEqual(htmlAfterDismiss, '', 'Dismissed shift key must keep pill hidden for that shift turn');
    // Checkout shift key is distinct -> still shows at 17:00!
    const htmlCheckoutAfterMorningDismiss = ReactDOMServer.renderToStaticMarkup(
      React.createElement(FloatingAttendanceReminder, {
        currentUser: worker,
        isOnAttendanceTab: false,
        initialTodayData: checkedInData,
        initialNowMs: vnMs(17, 0, 0),
        storage: mockStorage,
        onNavigateToAttendance: () => {}
      })
    );
    assert(htmlCheckoutAfterMorningDismiss.includes('Đã đến giờ tan làm (17:00)'), 'Checkout reminder uses distinct _OUT session key');

    // Immediately hides after check-in (during morning) & after check-out (after 17:00)
    assert.strictEqual(
      engine.evaluateRealtimeAttendanceAlert({ todayData: checkedInData, user: worker, isOnAttendanceTab: false, nowMs: vnMs(8, 11, 0) }).visible,
      false,
      'Late pill turns off immediately after check-in'
    );
    const completedData = {
      ...checkedInData,
      today_record: { check_in_time: '08:02:00', check_out_time: '17:05:00' },
      alert_context: { ...checkedInData.alert_context, has_checked_out: true, check_out_time: '17:05:00' }
    };
    assert.strictEqual(
      engine.evaluateRealtimeAttendanceAlert({ todayData: completedData, user: worker, isOnAttendanceTab: false, nowMs: vnMs(17, 10, 0) }).visible,
      false,
      'Checkout pill turns off immediately after check-out'
    );

    // TC4: Role permission gating (Worker / Accountant OFF / Accountant ON / Admin) & Off-day / Approved Leave exclusion
    const htmlAccOn = ReactDOMServer.renderToStaticMarkup(
      React.createElement(FloatingAttendanceReminder, {
        currentUser: accOn,
        dynamicPermissions: { accountant_manual_checkin: true },
        isOnAttendanceTab: false,
        initialTodayData: baseTodayData,
        initialNowMs: vnMs(7, 56, 0),
        onNavigateToAttendance: () => {}
      })
    );
    assert(htmlAccOn.includes('Sắp vào Ca Sáng · Còn 04p 00s'), 'Enabled Accountant displays pill identically to Worker');

    const htmlAccOff = ReactDOMServer.renderToStaticMarkup(
      React.createElement(FloatingAttendanceReminder, {
        currentUser: accOff,
        dynamicPermissions: { accountant_manual_checkin: false },
        isOnAttendanceTab: false,
        initialTodayData: baseTodayData,
        initialNowMs: vnMs(8, 10, 0),
        onNavigateToAttendance: () => {}
      })
    );
    assert.strictEqual(htmlAccOff, '', 'Disabled Accountant must NOT display pill');

    const htmlAdmin = ReactDOMServer.renderToStaticMarkup(
      React.createElement(FloatingAttendanceReminder, {
        currentUser: admin,
        isOnAttendanceTab: false,
        initialTodayData: baseTodayData,
        initialNowMs: vnMs(8, 10, 0),
        onNavigateToAttendance: () => {}
      })
    );
    assert.strictEqual(htmlAdmin, '', 'Admin must NOT display pill');

    const sundayData = { ...baseTodayData, alert_context: { ...baseTodayData.alert_context, is_sunday: true } };
    assert.strictEqual(
      engine.evaluateRealtimeAttendanceAlert({ todayData: sundayData, user: worker, isOnAttendanceTab: false, nowMs: vnMs(8, 10, 0) }).visible,
      false,
      'Sunday must suppress pill'
    );
    const leaveData = { ...baseTodayData, alert_context: { ...baseTodayData.alert_context, has_approved_full_leave: true, sessions: [] } };
    assert.strictEqual(
      engine.evaluateRealtimeAttendanceAlert({ todayData: leaveData, user: worker, isOnAttendanceTab: false, nowMs: vnMs(8, 10, 0) }).visible,
      false,
      'Approved leave must suppress pill'
    );
  });

  console.table(results);
  const failed = results.filter((r) => r.status === 'FAIL');
  if (failed.length > 0) {
    console.error('FRONTEND UI REGRESSION FAILURES:', failed);
    process.exit(1);
  }
  process.exit(0);
})();
