"""Turn-scoped continuation transport; independent of watch enablement."""
import asyncio
import json

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from . import continuations as store, stats_db
from .watch_api import bearer
from .watch_service import WatchDenied

router = APIRouter()


async def invoke(request, action, identifier=None):
    try:
        token = bearer(request)
        if action in {'create', 'schedule', 'result'}:
            raw = bytearray()
            async for chunk in request.stream():
                if len(raw) + len(chunk) > 65536:
                    raise ValueError('invalid_continuation_request')
                raw.extend(chunk)
            body = json.loads(raw)
            if action == 'schedule' and (not isinstance(body, dict) or 'run_at' not in body):
                raise ValueError('invalid_continuation_request')
            return await asyncio.to_thread(store.result if action == 'result' else store.create, token, body)
        rows = await asyncio.to_thread(store.inspect, token, identifier, action == 'cancel')
        if action == 'cancel':
            from .server import dispatcher
            await store.cancel_descendants(dispatcher, rows)
        return rows
    except (PermissionError, WatchDenied):
        return JSONResponse({'error': 'continuation_not_authorized'}, status_code=403)
    except (ValueError, TypeError, UnicodeError, RecursionError) as exc:
        errors = {'continuation_conflict': 409, 'parent_not_running': 409,
                  'step_not_running': 409, 'original_scope_unavailable': 409, 'continuation_not_found': 404}
        code = str(exc) if str(exc) in errors else 'invalid_continuation_request'
        return JSONResponse({'error': code}, status_code=errors.get(code, 400))


@router.post('/continuations')
async def create(request: Request):
    return await invoke(request, 'create')


@router.post('/continuations/schedule')
async def schedule(request: Request):
    return await invoke(request, 'schedule')


@router.post('/continuations/result')
async def result(request: Request):
    return await invoke(request, 'result')


@router.get('/flow-status')
async def flow_status(request: Request):
    from .server import _same_origin
    if not _same_origin(request):
        return JSONResponse({'error': 'forbidden'}, status_code=403)
    return JSONResponse(await asyncio.to_thread(stats_db.active_flow_status, browser=True),
                        headers={'Cache-Control': 'no-store'})


@router.get('/continuations')
async def list_continuations(request: Request):
    return await invoke(request, 'list')


@router.get('/continuations/{identifier}')
async def show(request: Request, identifier: str):
    return await invoke(request, 'show', identifier)


@router.post('/continuations/{identifier}/cancel')
async def cancel(request: Request, identifier: str):
    return await invoke(request, 'cancel', identifier)


@router.post('/flow-status/{identifier}/cancel')
async def cancel_pending(request: Request, identifier: str):
    from .server import _same_origin
    if not _same_origin(request) or request.headers.get('x-squid-action') != 'cancel':
        return JSONResponse({'error': 'forbidden'}, status_code=403)
    if not await asyncio.to_thread(store.cancel_pending, identifier):
        return JSONResponse({'error': 'no_longer_pending'}, status_code=409)
    return {'ok': True}
