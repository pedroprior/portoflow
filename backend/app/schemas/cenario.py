from typing import Literal

from pydantic import BaseModel, Field


class EncherEntrada(BaseModel):
    ocupacao_pct: int = Field(ge=1, le=95, description="Ocupação do pátio a alcançar, em %")


class EncherSaida(BaseModel):
    inseridos: int = Field(description="Containers postos no pátio agora")
    ocupacao_pct: float


class EscalaSantosEntrada(BaseModel):
    ocupacao_pct: int = Field(
        default=70, ge=0, le=95, description="Ocupação do pátio ao aplicar, em % (0 = blocos vazios)"
    )


class BlocoDimensoes(BaseModel):
    fileiras: int
    pilhas: int
    alturas: int


class Terminal(BaseModel):
    nome: str
    area_m2: int
    cais_m: int
    bercos: int
    capacidade_teu_ano: int
    blocos: int
    bloco: BlocoDimensoes
    colunas: int = Field(description="Colunas de blocos paralelas ao cais no layout 3D")
    ocupacao_inicial_pct: int = Field(description="Ocupação com que o pátio começa ao aplicar a Escala Santos")


class ReferenciaSantos(BaseModel):
    ano: int
    toneladas_ano: int
    teu_ano: int
    atracacoes_ano: int
    caminhoes_dia_pico: int
    teu_por_container: float
    teu_dia: int
    containers_dia: int
    navios_dia: float
    toneladas_dia: int
    teu_minuto: float = Field(description="TEU por minuto real no porto inteiro")


class CenarioSaida(BaseModel):
    cenario: Literal["crescente", "santos"]
    blocos_santos: list[str] = Field(description="Blocos com as dimensões de um bloco de RTG de Santos")
    blocos_total: int
    terminal: Terminal
    referencia: ReferenciaSantos
    blocos_abertos: list[str] = Field(default_factory=list)
    carga_inicial: EncherSaida | None = Field(default=None, description="Containers postos ao aplicar a Escala Santos")
