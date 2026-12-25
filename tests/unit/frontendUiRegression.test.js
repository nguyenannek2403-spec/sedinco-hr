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

    const idleCheckInHtml = ReactDOMServer.renderToStaticMarkup(
      React.createElement(
        ThemeProvider,
        null,
        React.createElement(OneTouchCheckIn, {
          currentUser: { ma_nv: 'NV001', ho_ten: 'Nguyễn Văn A' },
          todayEffective: { effective_code: 'NONE' }
        })
      )
    );
    assert(
      idleCheckInHtml.includes('CÔNG TY SEDINCO') &&
        idleCheckInHtml.includes('data-testid="btn-checkin"') &&
        !idleCheckInHtml.includes('Chưa chấm công hôm nay') &&
        !idleCheckInHtml.includes('CA QUY ĐỊNH') &&
        !idleCheckInHtml.includes('TRẠNG THÁI') &&
        !idleCheckInHtml.includes('data-testid="checkin-effective-status-card"'),
      'V75.1: OneTouchCheckIn removes redundant "Chưa chấm công hôm nay" notice and "CA QUY ĐỊNH"/"TRẠNG THÁI" strip'
    );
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

  await runCase('FE-V75.2-CLEANUP-01', 'V75.2 completely removes late attendance warning UI, countdown engine and redundant shift/status blocks', () => {
    assert(
      !fs.existsSync(path.join(frontendRoot, 'src/components/RealtimeAttendanceAlertCard.jsx')) &&
        !fs.existsSync(path.join(frontendRoot, 'src/components/FloatingAttendanceReminder.jsx')) &&
        !fs.existsSync(path.join(frontendRoot, 'src/utils/attendanceAlertEngine.js')),
      'Late attendance warning components and countdown engine files must be completely deleted'
    );

    const workerDashSrc = fs.readFileSync(path.join(frontendRoot, 'src/views/worker/WorkerDashboard.jsx'), 'utf8');
    const desktopDashSrc = fs.readFileSync(path.join(frontendRoot, 'src/views/desktop/DesktopDashboard.jsx'), 'utf8');
    const oneTouchSrc = fs.readFileSync(path.join(frontendRoot, 'src/components/OneTouchCheckIn.jsx'), 'utf8');

    const forbiddenDashboardPatterns = [
      'RealtimeAttendanceAlertCard',
      'FloatingAttendanceReminder',
      'attendanceAlertEngine',
      'CẢNH BÁO TRỄ',
      'SẮP TỚI GIỜ',
      'tới giờ chấm công',
      'so với giờ vào ca',
      'handleQuickAttendanceFromAlert'
    ];
    for (const pat of forbiddenDashboardPatterns) {
      assert(!workerDashSrc.includes(pat), `WorkerDashboard must not contain ${pat}`);
      assert(!desktopDashSrc.includes(pat), `DesktopDashboard must not contain ${pat}`);
      assert(!oneTouchSrc.includes(pat), `OneTouchCheckIn must not contain ${pat}`);
    }
    assert(
      !oneTouchSrc.includes('Chưa chấm công hôm nay') &&
        !oneTouchSrc.includes('CA QUY ĐỊNH') &&
        !oneTouchSrc.includes('sedinco-ticket-cutout'),
      'OneTouchCheckIn must not contain redundant pre-check-in notice or CA QUY ĐỊNH/TRẠNG THÁI strip'
    );
  });

  await runCase('FE-V76-HISTORY-PARITY-01', 'V76 moves forgot-checkout 1-tap alert to bottom of Lịch công, removes dead code & unifies Accountant 3 subtabs', () => {
    // 1) Dead orphan files deleted
    assert(
      !fs.existsSync(path.join(frontendRoot, 'src/services/zalo-auth.service.js')) &&
        !fs.existsSync(path.join(frontendRoot, 'src/utils/imageCompressor.js')) &&
        !fs.existsSync(path.join(frontendRoot, 'src/utils/imageHelper.js')),
      '3 orphan dead-code files must be deleted'
    );

    // 2) OneTouchCheckIn no longer renders forgot-checkout warning; dashboards remove duplicate fixCheckoutInfo modals
    const oneTouchSrc = fs.readFileSync(path.join(frontendRoot, 'src/components/OneTouchCheckIn.jsx'), 'utf8');
    const workerDashSrc = fs.readFileSync(path.join(frontendRoot, 'src/views/worker/WorkerDashboard.jsx'), 'utf8');
    const desktopDashSrc = fs.readFileSync(path.join(frontendRoot, 'src/views/desktop/DesktopDashboard.jsx'), 'utf8');
    const historySrc = fs.readFileSync(path.join(frontendRoot, 'src/views/worker/WorkerHistoryTab.jsx'), 'utf8');

    assert(
      !oneTouchSrc.includes('forgottenCheckout') && !oneTouchSrc.includes('onOpenFixCheckoutRequest'),
      'OneTouchCheckIn must not contain forgot-checkout banner or prop'
    );
    assert(
      !workerDashSrc.includes('fixCheckoutInfo') && !workerDashSrc.includes('checkInSyncKey'),
      'WorkerDashboard must remove redundant fixCheckoutInfo modal and checkInSyncKey'
    );
    assert(
      !desktopDashSrc.includes('fixCheckoutInfo') &&
        desktopDashSrc.includes('accountant-my-attendance-pill') &&
        desktopDashSrc.includes('accountant-my-history-pill') &&
        desktopDashSrc.includes('accountant-my-requests-pill') &&
        desktopDashSrc.includes('compactPadding={true}'),
      'DesktopDashboard must split Accountant my_attendance into 3 subtabs (Chấm công | Lịch công | Đơn từ) with compactPadding parity'
    );
    assert(
      !historySrc.includes('"07:30"') &&
        historySrc.includes('Ca 1 (Sáng)') &&
        historySrc.includes('Ca 2 (Chiều)') &&
        historySrc.includes('worker-day-pending-supplement-notice'),
      'WorkerHistoryTab must remove hardcoded 07:30 fallback, show Ca 1/Ca 2 breakdown, and surface pending supplement notice'
    );

    // 3) SSR render WorkerHistoryTab with bottom forgot-checkout 1-tap card (pending vs actionable)
    const dom = setupMockDom();
    const globals = { document: dom.doc, window: dom.win, localStorage: dom.localStorageMock };
    const { ThemeProvider } = loadFrontendModule('src/context/ThemeContext.jsx', globals);
    const WorkerHistoryTab = loadFrontendModule('src/views/worker/WorkerHistoryTab.jsx', globals).default;

    const historyHtml = ReactDOMServer.renderToStaticMarkup(
      React.createElement(
        ThemeProvider,
        null,
        React.createElement(WorkerHistoryTab, {
          currentUser: { ma_nv: 'NV001', ho_ten: 'Nguyễn Văn A' },
          onOpenPayslip: () => {},
          initialData: {
            logs: [],
            summary: { total_work_days: 12, on_time_count: 11, late_count: 1, total_late_minutes: 5, total_ot_hours: 2, effective_shift_start: '08:00', effective_shift_end: '17:30' },
            unclosed_records: [
              { iso_date: '2026-11-10', short_date: '10/11', check_in_time: '08:02:00', has_pending_request: false },
              { iso_date: '2026-11-09', short_date: '09/11', check_in_time: '08:05:00', has_pending_request: true, pending_request_status: 'pending' }
            ]
          }
        })
      )
    );
    assert(
      historyHtml.includes('data-testid="worker-history-forgot-checkout-section"') &&
        historyHtml.includes('Thiếu giờ ra: 2 ngày') &&
        historyHtml.includes('data-testid="forgot-checkout-fix-btn-2026-11-10"') &&
        historyHtml.includes('data-testid="forgot-checkout-pending-badge-2026-11-09"') &&
        !historyHtml.includes('data-testid="forgot-checkout-fix-btn-2026-11-09"') &&
        !historyHtml.includes('Chuẩn:'),
      'WorkerHistoryTab renders bottom forgot-checkout 1-tap card with pending duplicate guard and no redundant header Chuẩn badge'
    );
    assert(
      historyHtml.indexOf('worker-history-forgot-checkout-section') > historyHtml.indexOf('history-open-payslip-btn'),
      'Forgot-checkout section must sit cleanly at the bottom of Lịch công'
    );
  });

  await runCase('FE-V76-SHIFT-MODAL-01', 'V76 ShiftNotificationModal: all 9 edge cases, ZaUI compliance, single-responsibility & dead-code cleanup', () => {
    const dom = setupMockDom();
    const globals = { document: dom.doc, window: dom.win, localStorage: dom.localStorageMock };
    const { ThemeProvider } = loadFrontendModule('src/context/ThemeContext.jsx', globals);
    const { canRoleSelfCheckIn } = loadFrontendModule('src/constants/roles.js', globals);
    const engine = loadFrontendModule('src/utils/shiftNotificationEngine.js', globals);
    const ShiftNotificationModal = loadFrontendModule('src/components/ShiftNotificationModal.jsx', globals).default;

    // Edge Case 1: Strict 3-role permission gating via unified helper
    assert.strictEqual(canRoleSelfCheckIn({ role: 'worker' }), true);
    assert.strictEqual(canRoleSelfCheckIn({ role: 'accountant', dynamic_permissions: { accountant_manual_checkin: false } }), false);
    assert.strictEqual(canRoleSelfCheckIn({ role: 'accountant' }, { accountant_manual_checkin: true }), true);
    assert.strictEqual(canRoleSelfCheckIn({ role: 'admin', attendance_enabled: true }, { accountant_manual_checkin: true }), false);

    const customShiftData = {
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
          { key: 'MORNING', label: 'Ca sáng', start: '08:30', end: '12:00' },
          { key: 'AFTERNOON', label: 'Ca chiều', start: '13:30', end: '17:00' }
        ],
        waiver_windows: [],
        overnight_open_shift: null,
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

    // Edge Case 2: Sunday, Holiday, Approved Full Leave & Approved Waiver Window suppress modal
    assert.strictEqual(engine.evaluateShiftNotification({ todayData: { ...customShiftData, alert_context: { ...customShiftData.alert_context, is_sunday: true } }, user: worker, nowMs: vnMs(8, 40) }).shouldShow, false);
    assert.strictEqual(engine.evaluateShiftNotification({ todayData: { ...customShiftData, alert_context: { ...customShiftData.alert_context, is_holiday: true } }, user: worker, nowMs: vnMs(8, 40) }).shouldShow, false);
    assert.strictEqual(engine.evaluateShiftNotification({ todayData: { ...customShiftData, alert_context: { ...customShiftData.alert_context, has_approved_full_leave: true } }, user: worker, nowMs: vnMs(8, 40) }).shouldShow, false);
    const waivedData = { ...customShiftData, alert_context: { ...customShiftData.alert_context, waiver_windows: [{ start_mins: 510, end_mins: 570, type: 'DI_MUON' }] } };
    assert.strictEqual(engine.evaluateShiftNotification({ todayData: waivedData, user: worker, nowMs: vnMs(8, 45) }).shouldShow, false, 'Approved late waiver suppresses LATE modal');

    // Edge Case 4: Exact 3 dynamic windows around custom T_vào (08:30) and T_ra (17:00)
    assert.strictEqual(engine.evaluateShiftNotification({ todayData: customShiftData, user: worker, nowMs: vnMs(8, 10) }).shouldShow, false, 'Outside -15m pre-shift window');
    const up = engine.evaluateShiftNotification({ todayData: customShiftData, user: worker, nowMs: vnMs(8, 16) });
    assert.strictEqual(up.shouldShow, true);
    assert.strictEqual(up.state, 'UPCOMING');
    assert(up.formattedDuration === '14 phút 00 giây', `Expected 14m countdown, got ${up.formattedDuration}`);

    const late = engine.evaluateShiftNotification({ todayData: customShiftData, user: worker, nowMs: vnMs(8, 40) });
    assert.strictEqual(late.shouldShow, true);
    assert.strictEqual(late.state, 'LATE');
    assert.strictEqual(late.formattedDuration, '10 phút 00 giây');

    assert.strictEqual(engine.evaluateShiftNotification({ todayData: customShiftData, user: worker, nowMs: vnMs(10, 5) }).shouldShow, false, 'Past +90m morning late window');

    // Edge Case 3: Check-in / Check-out actual status gating
    assert.strictEqual(engine.evaluateShiftNotification({ todayData: customShiftData, user: worker, nowMs: vnMs(17, 5) }).shouldShow, false, 'Not checked in -> must NOT show checkout modal');
    const checkedInData = { ...customShiftData, alert_context: { ...customShiftData.alert_context, has_checked_in: true, check_in_time: '08:28:00' } };
    assert.strictEqual(engine.evaluateShiftNotification({ todayData: checkedInData, user: worker, nowMs: vnMs(8, 40) }).shouldShow, false, 'Already checked in -> must NOT show late check-in modal');
    const coDue = engine.evaluateShiftNotification({ todayData: checkedInData, user: worker, nowMs: vnMs(17, 5) });
    assert.strictEqual(coDue.shouldShow, true);
    assert.strictEqual(coDue.state, 'CHECKOUT_DUE');
    assert.strictEqual(engine.evaluateShiftNotification({ todayData: checkedInData, user: worker, nowMs: vnMs(19, 5) }).shouldShow, false, 'Past +120m checkout window');
    const checkedOutData = { ...checkedInData, alert_context: { ...checkedInData.alert_context, has_checked_out: true, check_out_time: '17:06:00' } };
    assert.strictEqual(engine.evaluateShiftNotification({ todayData: checkedOutData, user: worker, nowMs: vnMs(17, 10) }).shouldShow, false, 'Already checked out -> hidden');

    // Edge Case 5: 2-shift afternoon rollover + overnight NIGHT_SHIFT checkout
    const pmUp = engine.evaluateShiftNotification({ todayData: customShiftData, user: worker, nowMs: vnMs(13, 20) });
    assert.strictEqual(pmUp.shouldShow, true);
    assert.strictEqual(pmUp.state, 'UPCOMING');
    assert.strictEqual(pmUp.shiftKey, 'AFTERNOON');

    const nightOpenData = {
      ...customShiftData,
      alert_context: {
        ...customShiftData.alert_context,
        shift_type: 'NIGHT_SHIFT',
        has_checked_in: true,
        has_checked_out: false,
        overnight_open_shift: { record_date: '2026-12-09', check_in_time: '22:00:00', shift_end: '06:00' }
      }
    };
    const nightOut = engine.evaluateShiftNotification({ todayData: nightOpenData, user: worker, nowMs: vnMs(6, 10) });
    assert.strictEqual(nightOut.shouldShow, true);
    assert.strictEqual(nightOut.state, 'CHECKOUT_DUE');
    assert.strictEqual(nightOut.ackKey, '2026-12-09_NIGHT_OUT');

    // Edge Case 6: Defer ("Để sau") frequency cap + 1-time escalation UPCOMING -> LATE
    const memMap = new Map();
    const mockStorage = {
      getItem: (k) => (memMap.has(k) ? memMap.get(k) : null),
      setItem: (k, v) => memMap.set(k, String(v))
    };
    engine.acknowledgeShiftNotification('2026-12-10_MORNING_IN', 'UPCOMING', mockStorage);
    assert.strictEqual(engine.evaluateShiftNotification({ todayData: customShiftData, user: worker, nowMs: vnMs(8, 25), storage: mockStorage }).shouldShow, false, 'Deferred UPCOMING stays hidden while still early');
    const escalated = engine.evaluateShiftNotification({ todayData: customShiftData, user: worker, nowMs: vnMs(8, 35), storage: mockStorage });
    assert.strictEqual(escalated.shouldShow, true, 'Crossing into LATE allows 1-time escalation after early defer');
    assert.strictEqual(escalated.state, 'LATE');
    engine.acknowledgeShiftNotification('2026-12-10_MORNING_IN', 'LATE', mockStorage);
    assert.strictEqual(engine.evaluateShiftNotification({ todayData: customShiftData, user: worker, nowMs: vnMs(8, 45), storage: mockStorage }).shouldShow, false, 'Deferred LATE stays hidden for rest of shift');

    // Edge Cases 7, 8, 9: SSR ZaUI rendering, anti-overlap, single responsibility & dead-code cleanup
    const modalLateHtml = ReactDOMServer.renderToStaticMarkup(
      React.createElement(ThemeProvider, null, React.createElement(ShiftNotificationModal, {
        currentUser: worker,
        initialTodayData: customShiftData,
        initialNowMs: vnMs(8, 40),
        onGoToAttendance: () => {}
      }))
    );
    assert(
      modalLateHtml.includes('shift-modal-go-checkin-btn') &&
        modalLateHtml.includes('Đi tới chấm công') &&
        modalLateHtml.includes('Để sau') &&
        modalLateHtml.includes('min-h-[48px]') &&
        modalLateHtml.includes('min-h-[44px]') &&
        modalLateHtml.includes('whitespace-normal break-words') &&
        modalLateHtml.includes('Đã trễ 10 phút 00 giây') &&
        !modalLateHtml.includes('truncate'),
      'ShiftNotificationModal renders ZaUI senior-friendly dialog with >=48px/44px buttons & zero truncation'
    );

    const modalBlockedHtml = ReactDOMServer.renderToStaticMarkup(
      React.createElement(ThemeProvider, null, React.createElement(ShiftNotificationModal, {
        currentUser: worker,
        hasBlockingOverlay: true,
        initialTodayData: customShiftData,
        initialNowMs: vnMs(8, 40)
      }))
    );
    assert.strictEqual(modalBlockedHtml, '', 'Edge Case 7: Must not overlap when another modal/overlay is open');

    const modalAccOnHtml = ReactDOMServer.renderToStaticMarkup(
      React.createElement(ThemeProvider, null, React.createElement(ShiftNotificationModal, {
        currentUser: accOn,
        dynamicPermissions: { accountant_manual_checkin: true },
        initialTodayData: customShiftData,
        initialNowMs: vnMs(8, 16)
      }))
    );
    assert(modalAccOnHtml.includes('Còn 14 phút 00 giây'), 'Enabled Accountant renders ShiftNotificationModal identically to Worker');

    const modalAccOffHtml = ReactDOMServer.renderToStaticMarkup(
      React.createElement(ThemeProvider, null, React.createElement(ShiftNotificationModal, {
        currentUser: accOff,
        dynamicPermissions: { accountant_manual_checkin: false },
        initialTodayData: customShiftData,
        initialNowMs: vnMs(8, 40)
      }))
    );
    assert.strictEqual(modalAccOffHtml, '', 'Disabled Accountant must render nothing');

    const modalAdminHtml = ReactDOMServer.renderToStaticMarkup(
      React.createElement(ThemeProvider, null, React.createElement(ShiftNotificationModal, {
        currentUser: admin,
        initialTodayData: customShiftData,
        initialNowMs: vnMs(8, 40)
      }))
    );
    assert.strictEqual(modalAdminHtml, '', 'Admin must render nothing');

    const modalSrc = fs.readFileSync(path.join(frontendRoot, 'src/components/ShiftNotificationModal.jsx'), 'utf8');
    const oneTouchSrc = fs.readFileSync(path.join(frontendRoot, 'src/components/OneTouchCheckIn.jsx'), 'utf8');
    const indexSrc = fs.readFileSync(path.join(frontendRoot, 'src/pages/index.jsx'), 'utf8');
    const useAuthSrc = fs.readFileSync(path.join(frontendRoot, 'src/hooks/useAuth.js'), 'utf8');

    assert(
      !modalSrc.includes('/attendance/check-in') &&
        !modalSrc.includes('/attendance/check-out') &&
        !modalSrc.includes('executeSmartAttendanceFlow') &&
        !modalSrc.includes('chooseImage') &&
        modalSrc.includes('getActiveModalCount()') &&
        modalSrc.includes('clearInterval(timerId)'),
      'ShiftNotificationModal strictly follows Single Responsibility UI, anti-overlap & clean timer cleanup'
    );
    assert(!oneTouchSrc.includes('"/attendance/me"'), 'OneTouchCheckIn removes redundant /attendance/me fetch');
    assert(!indexSrc.includes('skippedPasswordChange') && !indexSrc.includes('skipPasswordChange'), 'HomePage removes unused skip-password destructures');
    assert(useAuthSrc.includes('attendance_enabled:') && !useAuthSrc.includes('u === "NV002"'), 'useAuth preserves attendance_enabled and removes legacy NV002 fallback');
  });

  await runCase('FE-REG-12', 'V77 Cross-Role Redundancy, FontScale & Dead Code Cleanup', async () => {
    // 1. FontScale system removed cleanly across app + index.html resets legacy scale
    assert(
      !fs.existsSync(path.join(frontendRoot, 'src/context/FontScaleContext.jsx')),
      'FontScaleContext.jsx must be deleted'
    );
    const indexHtml = fs.readFileSync(path.join(frontendRoot, 'index.html'), 'utf8');
    const appScss = fs.readFileSync(path.join(frontendRoot, 'src/css/app.scss'), 'utf8');
    const layoutSrc = fs.readFileSync(path.join(frontendRoot, 'src/components/layout.jsx'), 'utf8');
    const desktopDashSrc = fs.readFileSync(path.join(frontendRoot, 'src/views/desktop/DesktopDashboard.jsx'), 'utf8');
    const indexPageSrc = fs.readFileSync(path.join(frontendRoot, 'src/pages/index.jsx'), 'utf8');
    assert(
      indexHtml.includes("localStorage.removeItem('sedinco_font_scale')") &&
        indexHtml.includes("root.removeAttribute('data-font-scale')") &&
        indexHtml.includes("root.style.fontSize = ''"),
      'index.html must clean up legacy sedinco_font_scale and restore default 16px root'
    );
    assert(!appScss.includes('data-font-scale='), 'app.scss must remove data-font-scale CSS overrides');
    assert(!layoutSrc.includes('FontScaleProvider'), 'layout.jsx must not wrap FontScaleProvider');
    assert(!desktopDashSrc.includes('FontScaleSelector') && !desktopDashSrc.includes('onClearCache') && !desktopDashSrc.includes('showMobileBottomNav'), 'DesktopDashboard removes FontScaleSelector and dead props');
    assert(!indexPageSrc.includes('useFontScale') && !indexPageSrc.includes('onClearCache'), 'pages/index.jsx removes useFontScale and onClearCache');

    // 2. WorkerProfileTab SSR + single-API verification
    const WorkerProfileTab = loadFrontendModule('src/views/worker/WorkerProfileTab.jsx').default;
    const profileHtml = ReactDOMServer.renderToStaticMarkup(
      React.createElement(WorkerProfileTab, {
        currentUser: {
          ma_nv: 'NV007',
          ho_ten: 'Trần Văn Bảy',
          chuc_danh: 'Kỹ thuật viên',
          department: 'Khối Công trình',
          phone: '0912345678',
          role: 'worker',
          shift_type: 'MORNING_SHIFT'
        },
        onLogout: () => {},
        onChangePasswordRequest: () => {}
      })
    );
    assert(
      profileHtml.includes('Trần Văn Bảy') &&
        profileHtml.includes('Đang hoạt động') &&
        profileHtml.includes('07:30') &&
        profileHtml.includes('12:00') &&
        profileHtml.includes('Thẻ ngân hàng nhận lương') &&
        profileHtml.includes('Tài khoản &amp; Mật khẩu') &&
        profileHtml.includes('Đăng xuất'),
      'WorkerProfileTab keeps core personal info, shift hours, bank card, password and logout'
    );
    assert(
      !profileHtml.includes('NV007') &&
        !profileHtml.includes('Thống kê Công tháng') &&
        !profileHtml.includes('Phiếu lương Tháng') &&
        !profileHtml.includes('Cỡ chữ') &&
        !profileHtml.includes('<h2'),
      'WorkerProfileTab omits ma_nv badge, duplicate attendance stats, duplicate payslip, font scale and duplicate h2'
    );
    const profileSrc = fs.readFileSync(path.join(frontendRoot, 'src/views/worker/WorkerProfileTab.jsx'), 'utf8');
    assert(
      profileSrc.includes('"/auth/me"') &&
        !profileSrc.includes('"/attendance/me"') &&
        !profileSrc.includes('"/payroll/me"') &&
        !profileSrc.includes('"/notifications/my"'),
      'WorkerProfileTab calls only /auth/me (eliminating 3 redundant API calls)'
    );

    // 3. WorkerHistoryTab hosts the moved salary status banner cleanly
    const historySrc = fs.readFileSync(path.join(frontendRoot, 'src/views/worker/WorkerHistoryTab.jsx'), 'utf8');
    assert(
      historySrc.includes('"/payroll/me"') &&
        historySrc.includes('pending-salary-report-banner') &&
        historySrc.includes('REPORT_SENT') &&
        historySrc.includes('CONFIRMED') &&
        historySrc.includes('PAID'),
      'WorkerHistoryTab displays salary payout status banner above payslip CTA'
    );

    // 4. WorkerRequestsTab removes duplicate h2 and dead prefill props
    const requestsSrc = fs.readFileSync(path.join(frontendRoot, 'src/views/worker/WorkerRequestsTab.jsx'), 'utf8');
    assert(
      !requestsSrc.includes('prefillFixDate') &&
        !requestsSrc.includes('prefillCheckInTime') &&
        !requestsSrc.includes('onClearPrefill') &&
        !requestsSrc.includes('<h2'),
      'WorkerRequestsTab removes dead prefill props and duplicate h2 heading'
    );

    // 5. DesktopHeader & DesktopSidebar deduplication
    const headerSrc = fs.readFileSync(path.join(frontendRoot, 'src/components/DesktopHeader.jsx'), 'utf8');
    const sidebarSrc = fs.readFileSync(path.join(frontendRoot, 'src/components/DesktopSidebar.jsx'), 'utf8');
    assert(
      !headerSrc.includes('Tài Khoản & Cỡ Chữ') &&
        !headerSrc.includes('KeyRound') &&
        !headerSrc.includes('LogOut') &&
        headerSrc.includes('onChangePasswordRequest'),
      'DesktopHeader removes duplicate password/logout buttons & old title while preserving Bell password navigation'
    );
    assert(
      !sidebarSrc.includes('currentUser?.ma_nv || "ADMIN"') &&
        sidebarSrc.includes('ROLE_LABELS[effectiveRole]'),
      'DesktopSidebar displays clean role label instead of login ID/ma_nv'
    );

    // 6. Dead exports cleaned in authService & attendance.service while keeping fetchDynamicBranchQr
    const authSvcSrc = fs.readFileSync(path.join(frontendRoot, 'src/services/authService.js'), 'utf8');
    const attSvcSrc = fs.readFileSync(path.join(frontendRoot, 'src/services/attendance.service.js'), 'utf8');
    assert(
      !authSvcSrc.includes('loadSkipPasswordChange') &&
        !authSvcSrc.includes('saveSkipPasswordChange') &&
        !authSvcSrc.includes('resolveSession') &&
        !authSvcSrc.includes('loginWithCredentials') &&
        !authSvcSrc.includes('logoutSession'),
      'authService.js removes 5 unused exports'
    );
    assert(
      !attSvcSrc.includes('fetchTodayAndMonthlyStatus') &&
        attSvcSrc.includes('fetchDynamicBranchQr'),
      'attendance.service.js removes unused fetchTodayAndMonthlyStatus while keeping fetchDynamicBranchQr'
    );
  });

  await runCase('FE-UIUX-PRO-01', 'UI/UX Pro Max: >=12px readable scale, zero JSX truncation/line-clamp & 100dvh viewport hygiene', () => {
    const tokensCss = fs.readFileSync(path.join(frontendRoot, 'src/css/layout-tokens.css'), 'utf8');
    assert(tokensCss.includes('--visual-vh: 100vh;'), 'layout-tokens.css must keep 100vh fallback for older WebViews');
    assert(
      /@supports\s*\(\s*height:\s*100dvh\s*\)\s*\{[\s\S]*--visual-vh:\s*100dvh;/.test(tokensCss),
      'layout-tokens.css must upgrade --visual-vh to 100dvh inside @supports (height: 100dvh)'
    );

    const srcRoot = path.join(frontendRoot, 'src');
    const sourceFiles = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(js|jsx|css|scss)$/.test(entry.name)) sourceFiles.push(full);
      }
    };
    walk(srcRoot);

    const sub12Matches = [];
    const truncateMatches = [];
    for (const file of sourceFiles) {
      const rel = path.relative(frontendRoot, file);
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
      lines.forEach((line, idx) => {
        if (/text-\[([0-9]|1[01])(\.[0-9]+)?px\]/.test(line)) {
          sub12Matches.push(`${rel}:${idx + 1}: ${line.trim()}`);
        }
        const trimmed = line.trim();
        const isComment =
          trimmed.startsWith('//') ||
          trimmed.startsWith('/*') ||
          trimmed.startsWith('*') ||
          trimmed.startsWith('{/*');
        if (!isComment && /\b(truncate|line-clamp-\d+)\b/.test(line)) {
          truncateMatches.push(`${rel}:${idx + 1}: ${trimmed}`);
        }
      });
    }

    assert.strictEqual(
      sub12Matches.length,
      0,
      `Found sub-12px Tailwind typography classes:\n${sub12Matches.join('\n')}`
    );
    assert.strictEqual(
      truncateMatches.length,
      0,
      `Found JSX truncate/line-clamp classes hiding labels:\n${truncateMatches.join('\n')}`
    );

    const dropdownSrc = fs.readFileSync(path.join(frontendRoot, 'src/components/overlays/DropdownMenu.jsx'), 'utf8');
    assert(dropdownSrc.includes('whitespace-normal break-words'), 'DropdownMenu labels must wrap cleanly');

    const sidebarSrc = fs.readFileSync(path.join(frontendRoot, 'src/components/DesktopSidebar.jsx'), 'utf8');
    assert(sidebarSrc.includes('whitespace-normal break-words'), 'DesktopSidebar brand/nav labels must wrap cleanly');

    const matrixSrc = fs.readFileSync(path.join(frontendRoot, 'src/components/AttendanceMatrixTable.jsx'), 'utf8');
    assert(
      matrixSrc.includes('title={dayTitle}') &&
        matrixSrc.includes('whitespace-normal break-words leading-tight'),
      'AttendanceMatrixTable calendar cells must wrap shift codes cleanly and expose full title tooltip'
    );
  });

  await runCase('FE-ZMP-BUNDLE-01', 'Zalo Mini App bundle avoids fragile dynamic lazy chunks and modulePreload (prevents iOS Importing a module script failed)', async () => {
    const viteCfg = fs.readFileSync(path.join(frontendRoot, 'vite.config.js'), 'utf8');
    assert(/base\s*:\s*['"]\.\/['"]/.test(viteCfg), 'vite.config.js must set relative base: "./" for Zalo Mini App CDN');
    assert(/modulePreload\s*:\s*false/.test(viteCfg), 'vite.config.js must set build.modulePreload: false to avoid iOS WKWebView preload failures');

    const srcDir = path.join(frontendRoot, 'src');
    const jsFiles = [];
    const walkSrc = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walkSrc(full);
        else if (/\.(js|jsx)$/.test(entry.name)) jsFiles.push(full);
      }
    };
    walkSrc(srcDir);

    const dynamicLazyMatches = [];
    for (const filePath of jsFiles) {
      const content = fs.readFileSync(filePath, 'utf8');
      const rel = path.relative(frontendRoot, filePath);
      if (/\b(?:React\.)?lazy\s*\(\s*\(\s*\)\s*=>\s*import\s*\(/.test(content)) {
        dynamicLazyMatches.push(rel);
      }
    }
    assert.strictEqual(
      dynamicLazyMatches.length,
      0,
      `Found React.lazy dynamic import chunks omitted from Zalo app-config.json: ${dynamicLazyMatches.join(', ')}`
    );

    const appConfigPath = path.join(frontendRoot, 'www/app-config.json');
    const assetsDir = path.join(frontendRoot, 'www/assets');
    if (fs.existsSync(appConfigPath) && fs.existsSync(assetsDir)) {
      const appCfg = JSON.parse(fs.readFileSync(appConfigPath, 'utf8'));
      const declared = new Set([...(appCfg.listSyncJS || []), ...(appCfg.listAsyncJS || [])]);
      const builtJs = fs.readdirSync(assetsDir).filter((f) => f.endsWith('.js')).map((f) => `assets/${f}`);
      const undeclared = builtJs.filter((f) => !declared.has(f));
      assert.strictEqual(
        undeclared.length,
        0,
        `Built JS chunks missing from www/app-config.json listSyncJS/listAsyncJS: ${undeclared.join(', ')}`
      );
    }
  });

  console.table(results);
  const failed = results.filter((r) => r.status === 'FAIL');
  if (failed.length > 0) {
    console.error('FRONTEND UI REGRESSION FAILURES:', failed);
    process.exit(1);
  }
  process.exit(0);
})();
