 import { redactLoggedRequestUrl } from './dataSanitizer.js';

export function handleHttpRouteError(error, request, reply) {
    const statusCode = Number.isInteger(error?.statusCode) && error.statusCode >= 400 && error.statusCode <= 599
        ? error.statusCode
        : 500;
    request.log.error({ err: error }, `Request failed: ${request.method} ${redactLoggedRequestUrl(request.url)} -> ${statusCode}`);
    reply.code(statusCode).send({
        error: statusCode >= 500 ? 'Internal server error' : String(error?.message || 'Request failed')
    });
}
