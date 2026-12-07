# PortoFlow

Gestão de containers em terminal portuário: agendamento de caminhões, portão (gate-in/gate-out), controle
de pátio e bloqueio de containers, com três perfis (administrador, operador e cliente).

Trabalho AV5 de Desenvolvimento de Aplicações Web (proposta própria, item 2.2 do enunciado).

**Stack:** PostgreSQL 16 + Alembic · Python 3.12 + FastAPI + Pydantic + SQLAlchemy · React 18 (Vite) + Mantine +
TanStack Query + Axios · Docker Compose.

## Subir do zero

Pré-requisito: Docker Desktop.

```bash
docker compose up --build     # o .env é opcional: sem ele, valem os valores de demonstração
```

| Serviço | Endereço |
| --- | --- |
| Interface | http://localhost:5173 |
| API (Swagger) | http://localhost:8000/docs |

Na subida, a API aplica as migrations e carrega o seed: 4 usuários, 2 clientes, 3 navios e escalas, 200 posições
de pátio, 20 containers (1 bloqueado) e janelas de 1 h para hoje e os próximos 7 dias. Para zerar o banco, rode
`docker compose down -v`.

### Usuários do seed

| Perfil | E-mail | Senha |
| --- | --- | --- |
| Administrador | admin@portoflow.com.br | `admin` |
| Operador | operador@portoflow.com.br | `admin` |
| Cliente (Transportes Oeste) | ana@transportesoeste.com.br | `admin` |
| Cliente (Importadora Sul) | bruno@importadorasul.com.br | `admin` |

Senhas de demonstração, para apresentação e testes. Para outras senhas, defina `SEED_SENHA_ADMIN` e
`SEED_SENHA_PADRAO` num `.env` (veja `.env.example`) **antes** da primeira subida, ou zere o banco com
`docker compose down -v`.

## Testes

Pelo Docker, sem instalar nada:

```bash
docker compose --profile testes run --rm testes
```

Ou localmente:

```bash
cd backend
python -m venv .venv
.venv/Scripts/pip install -r requirements-dev.txt     # Linux/Mac: .venv/bin/pip
.venv/Scripts/python -m pytest --cov=app
```

São **231 testes** (95% de cobertura) em SQLite em memória, sem precisar de Docker. O GitHub Actions
(`.github/workflows/testes.yml`) roda os mesmos testes e também aplica as migrations e o seed num PostgreSQL real.

## Simulação com robôs (Locust) e monitor ao vivo

Robôs que usam a API de verdade, vários ao mesmo tempo: clientes agendam, o portão faz gate-in/gate-out
(e remaneja quem estiver por cima), o pátio arruma pilhas altas e o admin abre janelas e cadastra containers.

```bash
docker compose --profile simulacao up --build -d
```

| | |
| --- | --- |
| Painel do Locust (quantos robôs, start/stop, latência, erros por regra) | http://localhost:8089 |
| Monitor no PortoFlow: entre como admin → **Simulação** | http://localhost:5173/simulacao |

- O monitor mostra ocupação, containers por status, movimentações do último minuto, o feed das últimas
  movimentações e os **conflitos de empilhamento** (container em cima de outro cujo navio sai antes), tudo
  atualizado a cada 2 s. O mapa do **Pátio** também se atualiza sozinho.
- No Locust, respostas 400/404/409 contam como sucesso e aparecem como `ação [409 codigo]`: é a regra de negócio
  funcionando. Falha (vermelho) é só 5xx, 401/403 ou 422.
- Ao parar, o Locust confere as invariantes (nenhum container flutuando ou em duas posições, vagas das janelas
  coerentes) e escreve o resultado no log: `docker compose logs locust`.
- Relatório sem interface: `docker compose --profile simulacao run --rm locust -f /mnt/simulador/locustfile.py
  --host http://api:8000 --headless -u 50 -r 5 -t 5m --html /mnt/simulador/relatorio.html` (sai em
  `simulador/relatorio.html`).

**Alocação no pátio.** A posição sugerida no gate-in (`services/patio.py`, `sugerir_posicao`) é uma heurística
de empilhamento: chão primeiro; quando precisa empilhar, evita tamanho diferente e evita ficar em cima de
container cujo navio (ETD da escala) sai antes, e prefere a mesma escala embaixo.

## Documentação

| | |
| --- | --- |
| [Checklist de requisitos](docs/requisitos.md) | Cada requisito da AV5, onde está e como foi verificado |
| [Modelagem](docs/modelagem.md) | DER, modelo lógico e justificativas (NUMERIC, soft delete, carrinho no front etc.) |
| [Arquitetura](docs/arquitetura.md) | Serviços, camadas e o fluxo transacional do gate-in |
| [API](docs/api.md) | Rotas, códigos de status e formato de erro |
| [Manual de uso](docs/manual.md) | Passo a passo por perfil |
| [Pesquisa e UX](docs/ux-insights.md) | Como terminais reais operam e as decisões de interface que vieram disso |
| [O projeto](docs/projeto.md) | Introdução, regras de negócio, detalhes técnicos e conclusão (para apresentar) |
| [Apresentação](docs/apresentacao.md) | Roteiro da demo e respostas para a arguição |
| [TO-DO](TODO.md) | Próximos passos: robôs de simulação da operação em larga escala |

## Estrutura

```
backend/   FastAPI (routers → services → repositories/models), Alembic, seed, testes
frontend/  React + Vite (pages, components, contexts)
docs/      documentação
```
