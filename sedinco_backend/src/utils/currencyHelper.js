/**
 * Strict VND currency parser for Vietnamese & ISO numeric formats.
 * - Accepts finite numbers, VN thousand-separated strings ("10.000.000", "10,000,000", "10.000.000 đ"),
 *   and ISO/VN decimal strings ("10000000.50" -> 10000001, "10.000.000,50" -> 10000001).
 * - Never strips decimal points into concatenated integers ("10000000.50" must NEVER become 1000000050).
 * - Rejects NaN, Infinity, -Infinity, non-numeric strings, null/undefined/empty, unsafe integers,
 *   and negative values (unless allowNegative is true) with HTTP 400 INVALID_AMOUNT.
 */

function makeInvalidAmountError(fieldName, reason) {
    const err = new Error(`Giá trị ${fieldName} không hợp lệ (${reason}).`);
    err.statusCode = 400;
    err.code = 'INVALID_AMOUNT';
    return err;
}

function parseStrictVndAmount(rawVal, { fieldName = 'amount', allowNegative = false } = {}) {
    if (rawVal === undefined || rawVal === null) {
        throw makeInvalidAmountError(fieldName, 'không được để trống');
    }

    let numericValue;
    if (typeof rawVal === 'number') {
        if (!Number.isFinite(rawVal)) {
            throw makeInvalidAmountError(fieldName, 'phải là số hữu hạn');
        }
        numericValue = rawVal;
    } else if (typeof rawVal === 'string') {
        const stripped = rawVal.trim().replace(/\s*(?:vnđ|vnd|đ|₫)\s*$/i, '').trim();
        if (!stripped) {
            throw makeInvalidAmountError(fieldName, 'chuỗi rỗng');
        }

        const signMatch = stripped.match(/^([+-])?(.*)$/);
        const sign = signMatch && signMatch[1] === '-' ? -1 : 1;
        const body = signMatch ? signMatch[2].trim() : stripped;
        if (!body) {
            throw makeInvalidAmountError(fieldName, 'thiếu chữ số');
        }

        const hasDot = body.includes('.');
        const hasComma = body.includes(',');
        let normalized = null;

        if (/^\d+$/.test(body)) {
            normalized = body;
        } else if (hasDot && hasComma) {
            const lastDot = body.lastIndexOf('.');
            const lastComma = body.lastIndexOf(',');
            if (lastComma > lastDot && /^[1-9]\d{0,2}(\.\d{3})+,\d+$/.test(body)) {
                normalized = body.replace(/\./g, '').replace(',', '.');
            } else if (lastDot > lastComma && /^[1-9]\d{0,2}(,\d{3})+\.\d+$/.test(body)) {
                normalized = body.replace(/,/g, '');
            }
        } else if (hasDot) {
            if (/^[1-9]\d{0,2}(\.\d{3})+$/.test(body)) {
                normalized = body.replace(/\./g, '');
            } else if (/^\d+\.\d+$/.test(body)) {
                normalized = body;
            }
        } else if (hasComma) {
            if (/^[1-9]\d{0,2}(,\d{3})+$/.test(body)) {
                normalized = body.replace(/,/g, '');
            } else if (/^\d+,\d+$/.test(body)) {
                normalized = body.replace(',', '.');
            }
        }

        if (normalized === null) {
            throw makeInvalidAmountError(fieldName, `định dạng "${rawVal}" không hợp lệ`);
        }

        const parsed = Number(normalized);
        if (!Number.isFinite(parsed)) {
            throw makeInvalidAmountError(fieldName, 'vượt giới hạn số học');
        }
        numericValue = sign * parsed;
    } else {
        throw makeInvalidAmountError(fieldName, 'kiểu dữ liệu không hợp lệ');
    }

    if (!allowNegative && numericValue < 0) {
        throw makeInvalidAmountError(fieldName, 'không được nhỏ hơn 0');
    }

    const rounded = Math.round(numericValue);
    if (!Number.isSafeInteger(rounded)) {
        throw makeInvalidAmountError(fieldName, 'vượt giới hạn số nguyên an toàn');
    }
    return rounded === 0 ? 0 : rounded;
}

module.exports = {
    parseStrictVndAmount
};
