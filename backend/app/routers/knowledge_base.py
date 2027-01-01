"""The shared knowledge base (BL-197), owner side.

GET    /api/v1/knowledge-base        every entry with the agents it is shared with
POST   /api/v1/knowledge-base        add an entry
PUT    /api/v1/knowledge-base/{id}   change an entry (text and which agents may read it)
DELETE /api/v1/knowledge-base/{id}   delete an entry

Only the owner or an admin may use them. Agents have read-only tools instead (memory_bridge.py)."""
from fastapi import APIRouter, Depends, HTTPException, Request

from app.auth.middleware import principal_of
from app.routers.agents import get_runtime
from app.schemas.knowledge_base import KnowledgeEntryIn, KnowledgeEntryOut, KnowledgeList
from app.services import knowledge_base as kb
from app.services.local_access_policy import require_local_access
from app.services.thread_runtime import ThreadRuntime

router = APIRouter(prefix="/knowledge-base", tags=["Knowledge base"], dependencies=[Depends(require_local_access)])


def _admin_only(request: Request) -> None:
    principal = principal_of(request.scope)
    if principal is not None and not principal.is_admin:
        raise HTTPException(status_code=403, detail={
            "error_code": "knowledge_base_requires_admin",
            "message": "The knowledge base can only be changed from the web app.",
        })


def _refused(error: kb.KnowledgeError) -> HTTPException:
    return HTTPException(status_code=422, detail={"error_code": f"knowledge_{error.code}", "message": error.message})


def _missing() -> HTTPException:
    return HTTPException(status_code=404, detail={"error_code": "knowledge_not_found", "message": "Entry not found."})


@router.get("", response_model=KnowledgeList)
async def list_entries(request: Request, rt: ThreadRuntime = Depends(get_runtime)):
    _admin_only(request)
    async with rt.session() as db:
        entries = await kb.list_entries(db, rt.owner_id)
    return {"entries": entries, "max_entries": kb.ENTRY_MAX, "max_title": kb.TITLE_MAX, "max_body": kb.BODY_MAX}


@router.post("", response_model=KnowledgeEntryOut, status_code=201)
async def add_entry(body: KnowledgeEntryIn, request: Request, rt: ThreadRuntime = Depends(get_runtime)):
    _admin_only(request)
    async with rt.session() as db:
        try:
            return await kb.create(db, rt.owner_id, **body.model_dump())
        except kb.KnowledgeError as error:
            raise _refused(error) from error


@router.put("/{entry_id}", response_model=KnowledgeEntryOut)
async def change_entry(entry_id: int, body: KnowledgeEntryIn, request: Request, rt: ThreadRuntime = Depends(get_runtime)):
    _admin_only(request)
    async with rt.session() as db:
        try:
            found = await kb.update(db, rt.owner_id, entry_id, **body.model_dump())
        except kb.KnowledgeError as error:
            raise _refused(error) from error
    if found is None:
        raise _missing()
    return found


@router.delete("/{entry_id}", status_code=204)
async def delete_entry(entry_id: int, request: Request, rt: ThreadRuntime = Depends(get_runtime)):
    _admin_only(request)
    async with rt.session() as db:
        if not await kb.delete_entry(db, rt.owner_id, entry_id):
            raise _missing()
