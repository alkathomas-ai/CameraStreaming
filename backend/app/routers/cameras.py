from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException
from sqlmodel import Session, select

from ..db import get_session
from ..models import Camera
from ..schemas import CameraCreate, CameraRead, CameraUpdate
from ..services.mediamtx import mediamtx, record_path, stream_paths, strip_credentials
from .playback import delete_recordings

router = APIRouter(prefix="/api/cameras", tags=["cameras"])


def to_read(cam: Camera) -> CameraRead:
    return CameraRead(**cam.model_dump(exclude={"password"}), has_password=bool(cam.password), streams=stream_paths(cam), record_path=record_path(cam))


def _normalize_urls(cam: Camera) -> None:
    """Move credentials embedded in URLs into the username/password fields."""
    for attr in ("main_url", "sub_url"):
        url = getattr(cam, attr)
        if not url:
            continue
        clean, user, pwd = strip_credentials(url.strip())
        setattr(cam, attr, clean)
        if user and not cam.username:
            cam.username, cam.password = user, pwd


@router.get("", response_model=list[CameraRead])
def list_cameras(session: Session = Depends(get_session)):
    return [to_read(c) for c in session.exec(select(Camera).order_by(Camera.id)).all()]


@router.get("/{cam_id}", response_model=CameraRead)
def get_camera(cam_id: int, session: Session = Depends(get_session)):
    cam = session.get(Camera, cam_id)
    if not cam:
        raise HTTPException(404, "Camera not found")
    return to_read(cam)


@router.post("", response_model=CameraRead, status_code=201)
async def create_camera(data: CameraCreate, session: Session = Depends(get_session)):
    cam = Camera.model_validate(data)
    if not cam.sub_url:
        cam.sub_url = None
    _normalize_urls(cam)
    session.add(cam)
    session.commit()
    session.refresh(cam)
    await mediamtx.sync()
    return to_read(cam)


@router.patch("/{cam_id}", response_model=CameraRead)
async def update_camera(cam_id: int, data: CameraUpdate, session: Session = Depends(get_session)):
    cam = session.get(Camera, cam_id)
    if not cam:
        raise HTTPException(404, "Camera not found")
    changes = data.model_dump(exclude_unset=True)
    if changes.get("password") is None:
        changes.pop("password", None)
    for k, v in changes.items():
        setattr(cam, k, v if v != "" or k == "password" else None)
    if not cam.main_url:
        raise HTTPException(422, "main_url is required")
    _normalize_urls(cam)
    cam.updated_at = datetime.now(timezone.utc)
    session.add(cam)
    session.commit()
    session.refresh(cam)
    await mediamtx.sync()
    return to_read(cam)


@router.delete("/{cam_id}", status_code=204)
async def delete_camera(cam_id: int, keep_recordings: bool = False, session: Session = Depends(get_session)):
    cam = session.get(Camera, cam_id)
    if not cam:
        raise HTTPException(404, "Camera not found")
    session.delete(cam)
    session.commit()
    await mediamtx.sync()
    # Camera ids can be reused by SQLite, so orphaned footage would show up under a new camera.
    if not keep_recordings:
        delete_recordings(cam_id)
