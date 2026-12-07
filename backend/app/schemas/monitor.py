from datetime import datetime

from pydantic import BaseModel, Field

from app.core.constantes import TipoMovimentacao


class ResumoPatio(BaseModel):
    posicoes: int
    ocupadas: int
    ocupacao_pct: float
    bloqueados: int
    conflitos_empilhamento: int = Field(
        description="Containers em cima de outro que sai antes (ETD da escala menor): remanejamento futuro"
    )
    teu: int = Field(description="TEU no pátio: 20' = 1, 40' = 2")
    blocos: int


class ResumoPorto(BaseModel):
    clientes: int = Field(description="Empresas (clientes) ativas")
    navios: int = Field(description="Navios ativos")
    escalas: dict[str, int] = Field(description="Escalas ativas por status")


class Evento(BaseModel):
    id: int
    tipo: TipoMovimentacao
    container: str
    origem: str | None
    destino: str | None
    usuario: str
    observacao: str | None
    criado_em: datetime | None


class PainelSaida(BaseModel):
    gerado_em: datetime
    patio: ResumoPatio
    porto: ResumoPorto
    containers: dict[str, int] = Field(description="Quantidade de containers ativos por status")
    agendamentos_confirmados: int
    movimentacoes_total: dict[str, int]
    movimentacoes_ultimo_minuto: dict[str, int]
    eventos: list[Evento] = Field(description="Últimas movimentações, da mais recente para a mais antiga")
