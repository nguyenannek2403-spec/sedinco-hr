const zaloWebhookService = require('../services/zaloWebhookService');
const { logRejection } = require('../utils/structuredLogger');

const WEBHOOK_SYNC_BUDGET_MS = 1400;

async function processWithRetry(eventPayload, ctx, maxAttempts = 3) {
    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            return await zaloWebhookService.processZaloWebhookEvent(eventPayload, ctx);
        } catch (err) {
            lastErr = err;
            if (attempt < maxAttempts) {
                await new Promise((r) => setTimeout(r, attempt * 250));
            }
        }
    }
    logRejection({
        code: 'ZALO_WEBHOOK_RETRIES_EXHAUSTED',
        message: lastErr?.message || 'Zalo Webhook thất bại sau tất cả lần thử lại',
        actor_id: 'zalo_webhook',
        ip: ctx?.ip_address || '',
        details: { event: eventPayload?.event || eventPayload?.event_name || 'unknown', attempts: maxAttempts }
    });
    throw lastErr;
}

class WebhookController {
    async pingZaloWebhook(req, res) {
        return res.status(200).json({
            success: true,
            status: 'ready',
            endpoint: '/api/webhooks/zalo'
        });
    }

    async receiveZaloWebhook(req, res, next) {
        const headerSig = req.headers['x-zevent-signature'] || req.headers['X-ZEvent-Signature'];
        const verification = zaloWebhookService.verifyIncomingRequest(req.body, headerSig);

        if (!verification.ok) {
            res.locals.rejection_code = verification.code;
            return res.status(verification.statusCode).json({
                success: false,
                code: verification.code,
                message: verification.message
            });
        }

        const eventPayload = req.body;
        const ip_address = req.ip || req.socket?.remoteAddress || '';
        const ctx = { ip_address, signature: headerSig };

        if (process.env.NODE_ENV === 'test') {
            try {
                const outcome = await zaloWebhookService.processZaloWebhookEvent(eventPayload, ctx);
                return res.status(200).json({
                    success: true,
                    message: 'ok',
                    data: outcome
                });
            } catch (err) {
                return next(err);
            }
        }

        // Tuân thủ SLA <= 2 giây của Zalo Webhook: chờ trong ngân sách 1400ms để phát hiện lỗi tức thì;
        // nếu vượt ngân sách mới phản hồi 200 và tiếp tục retry nền (không nuốt lỗi im lặng).
        let timedOut = false;
        let slaTimer = null;
        const processingPromise = zaloWebhookService.processZaloWebhookEvent(eventPayload, ctx);
        const slaBudgetPromise = new Promise((resolve) => {
            slaTimer = setTimeout(() => {
                timedOut = true;
                resolve('SLA_TIMEOUT');
            }, WEBHOOK_SYNC_BUDGET_MS);
            if (typeof slaTimer.unref === 'function') slaTimer.unref();
        });

        try {
            const raceResult = await Promise.race([
                processingPromise.then((data) => ({ done: true, data })),
                slaBudgetPromise
            ]);
            if (slaTimer) clearTimeout(slaTimer);

            if (raceResult && raceResult.done) {
                return res.status(200).json({
                    success: true,
                    message: 'ok'
                });
            }

            // Đã chạm ngưỡng SLA: trả HTTP 200 cho Zalo và giám sát promise + retry nền nếu fail
            processingPromise.catch((err) => {
                console.error('[ZaloWebhook] Sự kiện quá SLA gặp lỗi, kích hoạt retry:', err?.message || err);
                void processWithRetry(eventPayload, ctx, 2).catch(() => {});
            });

            return res.status(200).json({
                success: true,
                message: 'ok'
            });
        } catch (err) {
            if (slaTimer) clearTimeout(slaTimer);
            if (!timedOut) {
                return next(err);
            }
            return res.status(200).json({ success: true, message: 'ok' });
        }
    }
}

module.exports = new WebhookController();
