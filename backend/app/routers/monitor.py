from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session

from app.core.database import get_db
from app.core.deps import so_admin
from app.models import Usuario
from app.schemas.monitor import PainelSaida
from app.services import monitor as servico

router = APIRouter(tags=["Monitor"])


@router.get(
    "/monitor/painel",
    response_model=PainelSaida,
    summary="Painel da operação ao vivo (ocupação, movimentações e últimos eventos)",
    description="Feito para ser consultado a cada poucos segundos pela tela de Simulação do admin.",
)
def painel(
    eventos: int = Query(default=20, ge=1, le=100, description="Quantas movimentações recentes trazer"),
    _: Usuario = Depends(so_admin),
    db: Session = Depends(get_db),
):
    return servico.painel(db, limite_eventos=eventos)
