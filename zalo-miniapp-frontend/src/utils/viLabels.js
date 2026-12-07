/**
 * Nguồn chân lý thống nhất cho nhãn tiếng Việt hiển thị trên giao diện người dùng cuối.
 * Tuyệt đối không hiển thị mã lập trình tiếng Anh lên màn hình người dùng.
 */

export const SHIFT_OPTIONS = [
  { value: 'FULL_DAY', label: 'Ca hành chính' },
  { value: 'MORNING_SHIFT', label: 'Ca sáng' },
  { value: 'AFTERNOON_SHIFT', label: 'Ca chiều' },
  { value: 'NIGHT_SHIFT', label: 'Ca tối' }
];

export const CORRECTION_MODES = [
  { value: 'CHECK_IN', label: 'Quên giờ vào', desc: 'Có giờ ra nhưng thiếu giờ vào đầu ca' },
  { value: 'CHECK_OUT', label: 'Quên giờ ra', desc: 'Đã chấm giờ vào nhưng quên bấm ra ca' },
  { value: 'BOTH', label: 'Quên cả vào & ra', desc: 'Có đi làm nhưng điện thoại hết pin / lỗi cả ngày' },
  { value: 'SHIFT_CHANGE', label: 'Đổi ca làm việc', desc: 'Làm lệch khung giờ chuẩn do điều động đột xuất' }
];

const ROLE_LABELS = {
  admin: 'Quản trị viên',
  accountant: 'Kế toán',
  worker: 'Nhân viên',
  employee: 'Nhân viên'
};

export function getRoleLabel(role) {
  const key = String(role || 'worker').trim().toLowerCase();
  return ROLE_LABELS[key] || 'Nhân viên';
}

export function getShiftLabel(shiftCode) {
  const code = String(shiftCode || 'FULL_DAY').trim().toUpperCase();
  const found = SHIFT_OPTIONS.find((item) => item.value === code);
  return found ? found.label : 'Ca hành chính';
}

export function getRequestTypeLabel(type) {
  const raw = String(type || '').trim();
  const upper = raw.toUpperCase();
  const lower = raw.toLowerCase();

  if (!raw) return 'Đơn đề xuất';
  if (upper === 'SALARY_ADVANCE' || upper === 'ADVANCE' || lower.includes('ứng lương') || lower.includes('tạm ứng')) {
    return 'Xin ứng lương';
  }
  if (upper === 'CONG_TAC' || upper === 'BUSINESS_TRIP' || lower.includes('công tác')) {
    return 'Đi công tác / Ngoài công trình';
  }
  if (
    upper === 'LATE_EARLY' ||
    upper === 'XIN_DI_MUON' ||
    upper === 'VE_SOM' ||
    lower.includes('đi muộn') ||
    lower.includes('về sớm')
  ) {
    return 'Xin đi muộn / Về sớm';
  }
  if (
    upper === 'ATTENDANCE_COMPENSATION' ||
    upper === 'ATTENDANCE_SUPPLEMENT' ||
    upper === 'COMPENSATION' ||
    upper === 'CT' ||
    upper === 'FORGOT_CHECKIN' ||
    lower.includes('bổ sung') ||
    lower.includes('cập nhật công') ||
    lower.includes('quên chấm') ||
    lower.includes('giờ ra')
  ) {
    return 'Bổ sung công / Quên chấm giờ ra';
  }
  if (upper === 'OT' || upper === 'OVERTIME' || lower.includes('tăng ca') || lower.includes('làm thêm')) {
    return 'Đăng ký Tăng ca';
  }
  if (upper === 'KP' || upper === 'UNPAID' || upper === 'UNPAID_LEAVE' || lower.includes('không lương')) {
    return 'Nghỉ không lương';
  }
  if (upper === 'OM' || lower.includes('ốm đau')) {
    return 'Nghỉ ốm đau (Chế độ BHXH)';
  }
  if (upper === '0.5' || lower.includes('nửa ngày') || lower.includes('buổi')) {
    return 'Nghỉ phép nửa ngày';
  }
  if (upper === 'P' || upper === 'PAID_LEAVE' || upper === 'NGHI_PHEP' || upper === 'LEAVE' || upper === 'LEAVE_ANNUAL' || lower.includes('nghỉ phép') || lower.includes('phép năm') || lower.includes('có lương')) {
    return 'Nghỉ phép có lương';
  }
  // Nếu chuỗi gốc không chứa ký tự kỹ thuật viết liền bằng gạch dưới hoặc toàn chữ hoa tiếng Anh thì giữ lại
  if (/^[A-Z0-9_]+$/.test(raw)) {
    return 'Đơn đề xuất khác';
  }
  return raw;
}

export function getCorrectionModeLabel(mode) {
  const key = String(mode || '').trim().toUpperCase();
  const found = CORRECTION_MODES.find((item) => item.value === key);
  return found ? found.label : '';
}

const SHIFT_SCOPE_LABELS = {
  MORNING: 'Ca sáng',
  MORNING_SHIFT: 'Ca sáng',
  AFTERNOON: 'Ca chiều',
  AFTERNOON_SHIFT: 'Ca chiều',
  FULL_DAY: 'Cả ngày',
  CUSTOM: 'Tùy chỉnh giờ phút'
};

export function getShiftScopeLabel(shiftScope) {
  const key = String(shiftScope || '').trim().toUpperCase();
  return SHIFT_SCOPE_LABELS[key] || '';
}

function formatViDecimal(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return '0';
  const rounded = Math.round(n * 100) / 100;
  return new Intl.NumberFormat('vi-VN', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2
  }).format(Object.is(rounded, -0) ? 0 : rounded);
}

/**
 * Định dạng ngày chuẩn Việt Nam DD/MM/YYYY từ chuỗi YYYY-MM-DD / ISO / Date.
 */
export function formatVnDateDisplay(isoDate) {
  if (!isoDate) return '';
  if (isoDate instanceof Date) {
    if (Number.isNaN(isoDate.getTime())) return '';
    return new Intl.DateTimeFormat('vi-VN', {
      timeZone: 'Asia/Ho_Chi_Minh',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric'
    }).format(isoDate);
  }
  const raw = String(isoDate).trim();
  if (!raw) return '';
  if (/^\d{2}\/\d{2}\/\d{4}$/.test(raw)) return raw;
  if (/(?:Z|[+-]\d{2}:?\d{2})$/.test(raw)) {
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) {
      return new Intl.DateTimeFormat('vi-VN', {
        timeZone: 'Asia/Ho_Chi_Minh',
        day: '2-digit',
        month: '2-digit',
        year: 'numeric'
      }).format(parsed);
    }
  }
  const isoMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (isoMatch) {
    return `${isoMatch[3]}/${isoMatch[2]}/${isoMatch[1]}`;
  }
  const parsed = new Date(raw);
  if (!Number.isNaN(parsed.getTime())) {
    return new Intl.DateTimeFormat('vi-VN', {
      timeZone: 'Asia/Ho_Chi_Minh',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric'
    }).format(parsed);
  }
  return raw;
}

function parseVnDateTimeParts(rawValue) {
  if (!rawValue) return { dateDisplay: '', timeDisplay: '' };
  if (rawValue instanceof Date) {
    if (Number.isNaN(rawValue.getTime())) return { dateDisplay: '', timeDisplay: '' };
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Ho_Chi_Minh',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23'
    }).formatToParts(rawValue);
    const map = {};
    for (const p of parts) map[p.type] = p.value;
    const hh = map.hour === '24' ? '00' : map.hour;
    return {
      dateDisplay: `${map.day}/${map.month}/${map.year}`,
      timeDisplay: `${hh}:${map.minute}`
    };
  }

  const raw = String(rawValue).trim();
  if (!raw) return { dateDisplay: '', timeDisplay: '' };

  if (/(?:Z|[+-]\d{2}:?\d{2})$/.test(raw)) {
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) {
      return parseVnDateTimeParts(parsed);
    }
  }

  const isoDtMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s](\d{1,2}):(\d{2})(?::\d{2})?)?/);
  if (isoDtMatch) {
    const dateDisplay = `${isoDtMatch[3]}/${isoDtMatch[2]}/${isoDtMatch[1]}`;
    const timeDisplay =
      isoDtMatch[4] !== undefined && isoDtMatch[5] !== undefined
        ? `${String(isoDtMatch[4]).padStart(2, '0')}:${isoDtMatch[5]}`
        : '';
    return { dateDisplay, timeDisplay };
  }

  const vnDtMatch = raw.match(/^(\d{2})\/(\d{2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::\d{2})?)?/);
  if (vnDtMatch) {
    const dateDisplay = `${vnDtMatch[1]}/${vnDtMatch[2]}/${vnDtMatch[3]}`;
    const timeDisplay =
      vnDtMatch[4] !== undefined && vnDtMatch[5] !== undefined
        ? `${String(vnDtMatch[4]).padStart(2, '0')}:${vnDtMatch[5]}`
        : '';
    return { dateDisplay, timeDisplay };
  }

  return { dateDisplay: formatVnDateDisplay(raw), timeDisplay: '' };
}

/**
 * Định dạng khoảng thời gian chuẩn Việt Nam:
 * "Từ HH:mm DD/MM/YYYY → Đến HH:mm DD/MM/YYYY"
 */
export function formatVnDateTimeRange(startDatetime, endDatetime, fallbackDate = '') {
  const s = parseVnDateTimeParts(startDatetime);
  const e = parseVnDateTimeParts(endDatetime);

  if (s.dateDisplay && s.timeDisplay && e.dateDisplay && e.timeDisplay) {
    return `Từ ${s.timeDisplay} ${s.dateDisplay} → Đến ${e.timeDisplay} ${e.dateDisplay}`;
  }
  if (s.dateDisplay && s.timeDisplay && e.dateDisplay) {
    return `Từ ${s.timeDisplay} ${s.dateDisplay} → Đến ${e.dateDisplay}`;
  }
  if (s.dateDisplay && s.timeDisplay) {
    return `Từ ${s.timeDisplay} ${s.dateDisplay}`;
  }
  if (e.dateDisplay && e.timeDisplay) {
    return `Đến ${e.timeDisplay} ${e.dateDisplay}`;
  }
  if (s.dateDisplay && e.dateDisplay) {
    return s.dateDisplay === e.dateDisplay
      ? s.dateDisplay
      : `Từ ${s.dateDisplay} → Đến ${e.dateDisplay}`;
  }
  if (s.dateDisplay) return s.dateDisplay;
  if (e.dateDisplay) return e.dateDisplay;
  return formatVnDateDisplay(fallbackDate);
}

/**
 * Định dạng ước tính giờ / số công: VD "4 giờ (0,5 công)"
 */
export function formatEstimatedUnitsLabel(units, hours) {
  const u = Number(units);
  const h = Number(hours);
  const hasHours = Number.isFinite(h) && h > 0;
  const hasUnits = Number.isFinite(u) && u > 0;

  if (hasHours && hasUnits) {
    return `${formatViDecimal(h)} giờ (${formatViDecimal(u)} công)`;
  }
  if (hasHours) {
    return `${formatViDecimal(h)} giờ`;
  }
  if (hasUnits) {
    return `${formatViDecimal(u)} công`;
  }
  return '';
}

export function normalizeImpactedDates(raw) {
  let list = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === 'string' && raw.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) list = parsed;
    } catch {
      list = [];
    }
  }
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const formatted = formatVnDateDisplay(item);
    if (formatted && !seen.has(formatted)) {
      seen.add(formatted);
      out.push(formatted);
    }
  }
  return out;
}

export function getRequestStatusInfo(status) {
  const key = String(status || 'pending').trim().toLowerCase();
  if (key === 'approved') {
    return {
      label: 'Đã duyệt',
      bgClass: 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800/70'
    };
  }
  if (key === 'rejected') {
    return {
      label: 'Từ chối',
      bgClass: 'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/60 dark:text-rose-300 dark:border-rose-800/70'
    };
  }
  if (key === 'cancelled') {
    return {
      label: 'Đã hủy',
      bgClass: 'bg-slate-100 text-slate-600 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700'
    };
  }
  return {
    label: 'Chờ duyệt',
    bgClass: 'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800/70'
  };
}

export function getAttendanceStatusInfo(status) {
  const s = String(status || '').trim();
  if (s === '1') {
    return {
      label: 'Đủ công',
      shortLabel: 'Đủ công',
      credit: 1,
      creditText: '1,0 công',
      badgeClass: 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800/70'
    };
  }
  if (s === '1/OT') {
    return {
      label: 'Đủ công & Tăng ca',
      shortLabel: 'Công + Tăng ca',
      credit: 1,
      creditText: '1,0 công',
      badgeClass: 'bg-indigo-50 text-indigo-700 border-indigo-200 dark:bg-indigo-950/60 dark:text-indigo-300 dark:border-indigo-800/70'
    };
  }
  if (s === 'OT') {
    return {
      label: 'Làm thêm ngày nghỉ',
      shortLabel: 'Tăng ca',
      credit: 0,
      creditText: 'Tăng ca',
      badgeClass: 'bg-violet-50 text-violet-700 border-violet-200 dark:bg-violet-950/60 dark:text-violet-300 dark:border-violet-800/70'
    };
  }
  if (s === '0.5') {
    return {
      label: 'Nửa ngày công',
      shortLabel: 'Nửa công',
      credit: 0.5,
      creditText: '0,5 công',
      badgeClass: 'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800/70'
    };
  }
  if (s === 'P') {
    return {
      label: 'Nghỉ phép hưởng lương',
      shortLabel: 'Nghỉ phép',
      credit: 1,
      creditText: '1,0 (Phép)',
      badgeClass: 'bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-950/60 dark:text-sky-300 dark:border-sky-800/70'
    };
  }
  if (s === 'L') {
    return {
      label: 'Nghỉ lễ hưởng lương',
      shortLabel: 'Nghỉ lễ',
      credit: 1,
      creditText: '1,0 (Lễ)',
      badgeClass: 'bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-950/60 dark:text-blue-300 dark:border-blue-800/70'
    };
  }
  if (s === 'KP' || s === 'KL') {
    return {
      label: 'Nghỉ không lương',
      shortLabel: 'Không lương',
      credit: 0,
      creditText: '0 công',
      badgeClass: 'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700'
    };
  }
  if (s === 'KP_HALF') {
    return {
      label: 'Nghỉ không lương nửa ngày',
      shortLabel: 'Nghỉ 0,5 công',
      credit: 0.5,
      creditText: '0,5 công',
      badgeClass: 'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800/70'
    };
  }
  if (s === 'V') {
    return {
      label: 'Vắng không lý do',
      shortLabel: 'Vắng mặt',
      credit: 0,
      creditText: '0 công',
      badgeClass: 'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/60 dark:text-rose-300 dark:border-rose-800/70'
    };
  }
  if (s === 'NOT_CHECKED_IN') {
    return {
      label: 'Chưa chấm công',
      shortLabel: 'Chưa chấm',
      credit: 0,
      creditText: '—',
      badgeClass: 'bg-slate-100 text-slate-600 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700'
    };
  }
  if (s === '0') {
    return {
      label: 'Không tính công / Chưa đủ giờ',
      shortLabel: '0 công',
      credit: 0,
      creditText: '0 công',
      badgeClass: 'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/60 dark:text-rose-300 dark:border-rose-800/70'
    };
  }
  if (!s) {
    return {
      label: 'Chưa ghi nhận công',
      shortLabel: 'Nghỉ / Trống',
      credit: 0,
      creditText: '0 công',
      badgeClass: 'bg-slate-100 text-slate-500 border-slate-200 dark:bg-slate-800 dark:text-slate-400 dark:border-slate-700'
    };
  }
  return {
    label: s,
    shortLabel: s,
    credit: 0,
    creditText: s,
    badgeClass: 'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700'
  };
}

export const ACCOUNTANT_PERMISSION_GROUPS = [
  {
    id: 'attendance_requests',
    label: 'Nhóm 1: Quản lý Chấm công & Đơn từ',
    description: 'Kiểm soát quyền xem, điều chỉnh, khóa sổ chấm công và xử lý đơn từ nhân viên',
    color: 'text-blue-600 bg-blue-50 dark:bg-blue-950/60 dark:text-blue-300',
    items: [
      {
        key: 'attendance_view_all',
        name: 'Xem bảng chấm công toàn công ty',
        desc: 'Xem bảng công dạng thẻ nhân sự, nhật ký nghi vấn và thống kê đi làm toàn bộ nhân viên',
        defaultEnabled: true
      },
      {
        key: 'attendance_edit',
        name: 'Điều chỉnh ngày công',
        desc: 'Chỉnh sửa ngày công trực tiếp trên lịch công của từng nhân viên',
        defaultEnabled: false
      },
      {
        key: 'attendance_lock',
        name: 'Khóa sổ kỳ chấm công tháng',
        desc: 'Chốt đóng băng kỳ chấm công để chuẩn bị tính lương (Mở lại kỳ đã chốt thuộc quyền Giám đốc)',
        defaultEnabled: false
      },
      {
        key: 'accountant_manual_checkin',
        name: 'Bật chấm công cho Kế toán',
        desc: 'Mặc định tắt: hệ thống tự động lưu 1 công mỗi ngày làm việc (trừ Chủ nhật). Khi bật: Kế toán tự chấm công Vào/Ra như nhân viên bình thường và vẫn giữ nguyên toàn bộ ngày công tự động đã lưu trước đó.',
        defaultEnabled: false
      },
      {
        key: 'leave_view_all',
        name: 'Xem danh sách đơn từ & tăng ca',
        desc: 'Xem đơn xin nghỉ phép, bổ sung công, ứng lương và đăng ký tăng ca của toàn công ty',
        defaultEnabled: true
      },
      {
        key: 'leave_approve',
        name: 'Phê duyệt / Từ chối đơn nghỉ phép, bổ sung công & tăng ca',
        desc: 'Duyệt hoặc từ chối đơn từ và tăng ca của nhân viên khác (Không được tự duyệt đơn của chính mình)',
        defaultEnabled: false,
        sodWarning: 'Chặn tự duyệt đơn của chính mình'
      }
    ]
  },
  {
    id: 'employee_shift',
    label: 'Nhóm 2: Quản lý Hồ sơ Nhân sự & Phân ca',
    description: 'Quản lý danh sách nhân viên, thông tin hồ sơ, tài khoản và ca làm việc',
    color: 'text-purple-600 bg-purple-50 dark:bg-purple-950/60 dark:text-purple-300',
    items: [
      {
        key: 'employee_view',
        name: 'Xem danh sách & hồ sơ nhân viên',
        desc: 'Xem thông tin hồ sơ, mức lương hợp đồng và phụ cấp của cán bộ nhân viên',
        defaultEnabled: true
      },
      {
        key: 'employee_create',
        name: 'Thêm nhân viên mới',
        desc: 'Tạo hồ sơ nhân sự và cấp tài khoản đăng nhập cho nhân viên mới vào công ty',
        defaultEnabled: false
      },
      {
        key: 'employee_edit',
        name: 'Chỉnh sửa thông tin nhân viên',
        desc: 'Cập nhật họ tên, chức danh, mức lương cơ bản, phụ cấp và thông tin bảo hiểm',
        defaultEnabled: false
      },
      {
        key: 'employee_delete',
        name: 'Xóa hồ sơ nhân viên',
        desc: 'Xóa hồ sơ nhân viên không còn làm việc khỏi danh sách công ty',
        defaultEnabled: false,
        sodWarning: 'Thao tác nhạy cảm cần Giám đốc kiểm soát'
      },
      {
        key: 'employee_status_manage',
        name: 'Khóa / Mở khóa tài khoản nhân sự',
        desc: 'Tạm khóa tài khoản khi nghỉ việc hoặc kích hoạt lại tài khoản đang bị khóa',
        defaultEnabled: false
      },
      {
        key: 'shift_manage',
        name: 'Phân ca & Giờ làm việc',
        desc: 'Thiết lập loại ca làm việc, giờ vào/ra riêng cho từng nhân viên',
        defaultEnabled: false
      }
    ]
  },
  {
    id: 'payroll',
    label: 'Nhóm 3: Tính toán, Điều chỉnh & Chi trả Tiền lương',
    description: 'Kiểm soát quy trình tính lương, chốt phiếu lương, giải quyết khiếu nại và chi trả',
    color: 'text-emerald-600 bg-emerald-50 dark:bg-emerald-950/60 dark:text-emerald-300',
    items: [
      {
        key: 'payroll_view_all',
        name: 'Xem bảng lương toàn công ty',
        desc: 'Xem bảng thanh toán tiền lương, phụ cấp, thưởng phạt và trạng thái chi trả hàng tháng',
        defaultEnabled: true
      },
      {
        key: 'payroll_calculate',
        name: 'Tính toán lương & Điều chỉnh thưởng/phạt/tạm ứng',
        desc: 'Chạy tính lương toàn công ty và cập nhật thưởng nóng, phạt hoặc khấu trừ tạm ứng',
        defaultEnabled: true
      },
      {
        key: 'payroll_approve',
        name: 'Xử lý khiếu nại lương',
        desc: 'Kiểm tra và giải quyết các phản ánh sai lệch lương/công của nhân viên',
        defaultEnabled: false,
        sodWarning: 'Không được tự xử lý khiếu nại của chính mình'
      },
      {
        key: 'payroll_payment_status_manage',
        name: 'Cập nhật trạng thái chuyển khoản lương',
        desc: 'Xác nhận đã chuyển khoản lương từng nhân sự',
        defaultEnabled: false,
        sodWarning: 'Tách quyền giữa người kiểm tra và người chi trả'
      }
    ]
  },
  {
    id: 'config_reports',
    label: 'Nhóm 4: Cấu hình, Ngày lễ & Xuất báo cáo',
    description: 'Xuất file Excel phiếu lương và minh bạch các quyền độc quyền Giám đốc',
    color: 'text-indigo-600 bg-indigo-50 dark:bg-indigo-950/60 dark:text-indigo-300',
    items: [
      {
        key: 'payroll_export',
        name: 'Xuất báo cáo lương Excel (.xlsx)',
        desc: 'Tải file Excel phiếu lương và báo cáo xác nhận lương',
        defaultEnabled: true
      }
    ]
  }
];

export const ADMIN_SOD_EXCLUSIVE_ITEMS = [
  {
    name: 'Mở khóa kỳ chấm công đã chốt sổ',
    desc: 'Chỉ Quản trị viên / Giám đốc được phép mở lại kỳ công đã đóng băng để bảo vệ tính toàn vẹn dữ liệu'
  },
  {
    name: 'Cấu hình thông tin công ty, Wi-Fi & Quy tắc lương',
    desc: 'Chỉnh sửa vị trí chi nhánh, chính sách đi trễ, thử việc, tăng ca và mức lương âm'
  },
  {
    name: 'Quản lý lịch nghỉ lễ quốc gia & Vai trò/Thiết bị',
    desc: 'Thêm/xóa ngày lễ nhân hệ số 3.0x, phân vai Admin/Kế toán và duyệt đổi thiết bị nhân viên'
  },
  {
    name: 'Nhật ký kiểm toán an ninh & Cấu hình phân quyền',
    desc: 'Xem nhật ký thao tác hệ thống, ghim/dọn nhật ký và thay đổi quyền Kế toán'
  }
];

export function getAuditActionLabel(action) {
  const map = {
    LOGIN: 'Đăng nhập hệ thống',
    LOGOUT: 'Đăng xuất',
    CHANGE_PASSWORD: 'Đổi mật khẩu',
    CREATE_EMPLOYEE: 'Thêm hồ sơ nhân viên',
    UPDATE_EMPLOYEE: 'Cập nhật hồ sơ nhân viên',
    UPDATE_EMPLOYEE_STATUS: 'Đổi trạng thái tài khoản',
    UPDATE_EMPLOYEE_ROLE: 'Thay đổi vai trò nhân viên',
    UPDATE_EMPLOYEE_SHIFT: 'Cập nhật ca làm & định mức phép',
    DELETE_EMPLOYEE: 'Xóa nhân viên',
    CHECK_IN: 'Chấm công hàng ngày',
    UPDATE_ATTENDANCE: 'Chỉnh sửa ngày công',
    LOCK_ATTENDANCE_PERIOD: 'Chốt sổ kỳ công tháng',
    UNLOCK_ATTENDANCE_PERIOD: 'Mở lại kỳ công tháng',
    CREATE_REQUEST: 'Gửi đơn từ mới',
    APPROVE_REQUEST: 'Phê duyệt đơn từ',
    REJECT_REQUEST: 'Từ chối đơn từ',
    CANCEL_REQUEST: 'Hủy đơn từ',
    UPDATE_COMPANY: 'Cập nhật thông tin công ty',
    UPDATE_COMPANY_SETTINGS: 'Cập nhật cấu hình công ty',
    UPDATE_PERMISSION: 'Thay đổi quyền Kế toán',
    UPDATE_ACCOUNTANT_PERMISSIONS: 'Cập nhật phân quyền Kế toán',
    CLEANUP_AUDIT_LOGS: 'Dọn dẹp nhật ký định kỳ',
    TOGGLE_EMPLOYEE_KEEP_LOGS: 'Bật/tắt giữ lịch sử nhân sự',
    APPROVE_DEVICE: 'Duyệt đổi thiết bị mới',
    REJECT_DEVICE: 'Từ chối đổi thiết bị',
    REQUEST_DEVICE_CHANGE: 'Xin đổi điện thoại chấm công',
    CRITICAL_FRAUD: 'Cảnh báo chấm công bất thường',
    CONFIRM_SALARY: 'Nhân viên xác nhận phiếu lương',
    DISPUTE_SALARY: 'Nhân viên phản hồi sai lương',
    ADJUST_PAYROLL: 'Điều chỉnh thưởng/phạt/ứng lương',
    ZALO_REVOKE_CONSENT: 'Người dùng rút quyền Mini App',
    ZALO_APP_REVIEW_EVENT: 'Kết quả xét duyệt Zalo Mini App',
    ZALO_WEBHOOK_EVENT: 'Sự kiện Webhook từ Zalo'
  };
  const key = String(action || '').trim().toUpperCase();
  if (map[key]) return map[key];
  if (!key || /^[A-Z0-9_]+$/.test(key)) return 'Thao tác quản trị hệ thống';
  return String(action);
}

export function formatErrorMessage(rawMessage) {
  if (!rawMessage) return 'Đã có sự cố xảy ra. Vui lòng thử lại sau ít phút.';
  const msg = String(rawMessage).trim();

  if (msg.includes('Failed to fetch') || msg.includes('NetworkError') || msg.includes('Network Error')) {
    return 'Không thể kết nối đến máy chủ. Vui lòng kiểm tra mạng Wi-Fi hoặc 4G và thử lại.';
  }
  if (msg.includes('AbortError') || msg.toLowerCase().includes('timeout')) {
    return 'Hệ thống phản hồi chậm do mạng yếu. Vui lòng thử thao tác lại sau vài giây.';
  }

  // Làm sạch các nhãn kỹ thuật tiếng Anh nếu vẫn còn sót
  return msg
    .replace(/\s*\(403 Forbidden\)/gi, '')
    .replace(/\s*\(429 Rate Limit\)/gi, '')
    .replace(/\s*\(409 Conflict\)/gi, '')
    .replace(/\s*\(5xx\)/gi, '')
    .replace(/\s*\(SoD\)/gi, '')
    .replace(/\s*\(is_low_trust\)/gi, '')
    .replace(/\s*\(attendance_edit\)/gi, '')
    .replace(/\bTimeout\b/gi, 'Quá thời gian chờ');
}

export function resolveSafeActorName(rawActor, fallback = 'Quản trị viên') {
  const clean = String(rawActor || '').trim();
  if (!clean) return '';
  const low = clean.toLowerCase();
  if (low === 'admin' || low === 'administrator') return 'Quản trị viên';
  if (/^(NV\d+|TEST_[A-Z0-9_]+|EMP_[A-Z0-9_]+)$/i.test(clean)) {
    return fallback;
  }
  return clean.replace(/\s*\(\s*(?:NV\d+|ADMIN)\s*\)/gi, '').trim() || fallback;
}
