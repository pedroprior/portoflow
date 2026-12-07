# PortoFlow: gestão de containers em terminal portuário

Documento de apresentação do projeto: introdução, explicação, regras de negócio, detalhes técnicos e conclusão.
Para o roteiro da demonstração e as respostas da arguição, veja [apresentacao.md](apresentacao.md).

---

## 1. Introdução

Um terminal de containers recebe todos os dias caminhões que **entregam** cargas para exportação e
**retiram** cargas importadas. Sem controle, o resultado é fila no portão, caminhão chegando sem hora marcada,
container "perdido" no pátio e retrabalho com o guindaste para tirar um container que ficou embaixo de outro.

O **PortoFlow** organiza esse fluxo de ponta a ponta:

- o **cliente** (transportadora, importador ou exportador) **agenda** a ida do caminhão numa janela de horário;
- o **operador do portão** confere o agendamento e registra a **entrada (gate-in)** e a **saída (gate-out)**;
- o **pátio** recebe cada container numa posição sugerida pelo sistema e registra cada movimentação;
- o **administrador** cadastra navios, escalas, clientes e janelas, **bloqueia** containers com pendência e
  acompanha a operação ao vivo.

**Objetivo:** mostrar uma aplicação web completa, com autenticação, perfis, operações transacionais e regras de
negócio reais, que aguenta muitos usuários ao mesmo tempo sem quebrar a consistência dos dados.

---

## 2. Explicação: como o sistema funciona

### 2.1 Perfis

| Perfil | Quem é | O que faz |
| --- | --- | --- |
| **Administrador** | Gestão do terminal | Cadastros (navios, escalas, clientes, usuários, janelas), bloqueio e liberação de containers, expansão do pátio, monitor da operação e simulação |
| **Operador** | Equipe do portão e do pátio | Gate-in, gate-out, movimentação no pátio, consulta de agendamentos |
| **Cliente (externo)** | Transportadora / importador / exportador | Vê só os próprios containers, agenda e cancela idas do caminhão |

### 2.2 O ciclo de vida de um container

```
aguardando chegada ──(agendamento de ENTREGA + gate-in)──▶ no pátio ──(agendamento de RETIRADA + gate-out)──▶ saiu
                                                              │
                                                              └── movimentações internas (remanejamento)
```

1. O admin cadastra o container (código ISO 6346, tamanho, peso, cliente e a **escala**, isto é, a viagem do navio).
2. O cliente agenda a **entrega** numa janela com vaga, informando placa e motorista.
3. No portão, o operador busca por placa, código ou número do agendamento; o sistema mostra as pendências
   **antes** de gravar e sugere a posição no pátio.
4. O gate-in ocupa a posição, registra a movimentação e cumpre o agendamento, **tudo numa transação**.
5. Para sair, o cliente agenda a **retirada**; o gate-out só acontece se não houver bloqueio e nenhum container
   em cima.

### 2.3 Telas principais

- **Portão:** consulta e confirmação de entrada e saída.
- **Pátio:** mapa por bloco (fileira × pilha) com a altura de cada pilha, atualizado ao vivo.
- **Containers / Agendamentos / Cadastros:** listas com busca, filtros e paginação.
- **Simulação (admin):** monitor ao vivo do terminal e atalho para os robôs de carga (Locust).

---

## 3. Regras de negócio

### 3.1 Acesso e contas

| Regra | Comportamento |
| --- | --- |
| Login com e-mail e senha; senha guardada com **bcrypt** | Resposta com token **JWT** |
| Sem token ou token inválido | **401** |
| Perfil sem permissão para a rota | **403** |
| Cadastro feito pelo próprio cliente | Fica **pendente** até o admin aprovar; o CNPJ precisa já estar cadastrado |
| Cliente só enxerga dados da própria empresa | Containers e agendamentos de outras empresas não aparecem (nem por ID: 404) |
| E-mail único; usuário criado pelo admin precisa de senha com 8+ caracteres | **409** / **422** |

### 3.2 Cadastros

| Regra | Comportamento |
| --- | --- |
| Código do container no padrão **ISO 6346**, com dígito verificador | Código errado: **422** |
| Tamanho só **20'** ou **40'**; peso > 0 (`NUMERIC(10,2)`, nunca float) | **422** |
| Navio com número **IMO** de 7 dígitos, único | Duplicado: **409** |
| Escala (navio + viagem) única; **ETD depois do ETA** | **409** / **422** |
| Escala segue a ordem **prevista → atracada → encerrada** | Transição fora da ordem: **409** |
| Exclusões são **soft delete** (`ativo = false`) | O histórico nunca se perde |

### 3.3 Janelas e agendamentos (a "baixa de estoque" do sistema)

| Regra | Comportamento |
| --- | --- |
| Cada janela de horário tem um número de **vagas** (caminhões) | Sem vaga: **409 `janela_lotada`** |
| A vaga é baixada com **`SELECT ... FOR UPDATE`** na mesma transação que grava o agendamento | Dois clientes disputando a última vaga: **exatamente um consegue** |
| Um caminhão leva **até 2 containers de 20' ou 1 de 40'** | **422 `carga_do_caminhao`** |
| Entrega só de container **aguardando chegada**; retirada só de container **no pátio** | **409 `status_incompativel`** |
| Retirada de container **bloqueado** é recusada | **409 `container_bloqueado`** |
| Um container não pode ter dois agendamentos confirmados | **409 `agendamento_existente`** |
| Janela que já terminou não aceita agendamento | **409 `janela_encerrada`** |
| Cancelar **devolve a vaga** à janela; "cumprido" só o portão marca | Status manual só aceita `cancelado` |

### 3.4 Portão (gate-in e gate-out)

| Regra | Comportamento |
| --- | --- |
| Precisa de agendamento confirmado da operação certa | **409 `sem_agendamento`** |
| Chegada **dentro da janela** agendada | **409 `fora_da_janela`** |
| Placa diferente da agendada só com **justificativa** (fica no histórico) | **400 `placa_divergente`** |
| Gate-in em **uma transação**: ocupa a posição, grava a movimentação, muda o status e cumpre o agendamento | Qualquer falha: nada é gravado |
| Gate-out recusado se houver container **em cima** | **409 `container_por_baixo`** |
| Consulta prévia mostra todas as pendências **sem gravar nada** | O operador resolve antes de confirmar |

### 3.5 Pátio

| Regra | Comportamento |
| --- | --- |
| Uma posição comporta **um** container (`UNIQUE posicao_id` no banco) | Disputa pela mesma posição: um consegue, o outro recebe **409** |
| Operações na mesma pilha são serializadas (`FOR UPDATE` nas posições da pilha) | Ninguém empilha sobre um container que está saindo dali |
| Não existe container "flutuando": acima do chão, só sobre outro container | **409 `sem_apoio`** |
| Só se move o container do **topo** da pilha | **409 `container_por_baixo`** |
| Altura máxima de **5** containers | `CHECK` no banco |
| Toda entrada, saída e movimentação vira **histórico imutável** (origem, destino, usuário, hora) | Rastreabilidade completa |
| O admin pode **abrir blocos novos** (expansão do terminal) | Bloco repetido: **409 `bloco_existente`** |

### 3.6 Sugestão de posição (algoritmo de empilhamento)

O problema real se chama *Container Stacking / Block Relocation Problem*: cada container posto em cima de outro
que sai antes obriga um **remanejamento** (mover o de cima para liberar o de baixo), o que custa tempo de
guindaste. A previsão de saída usada é o **ETD da escala** (navio) do container.

Critérios, em ordem:

1. **Chão primeiro**: empilhar só quando falta chão.
2. Evitar **tamanho diferente** do container de baixo (20' sobre 40' ou o contrário).
3. Evitar ficar em cima de **qualquer container da pilha que sai antes**.
4. Preferir a **mesma escala** embaixo: os dois embarcam no mesmo navio.
5. Desempate pelo endereço (bloco, fileira, pilha), para a sugestão ser previsível.

O monitor mostra os **conflitos de empilhamento** (containers em cima de outro que sai antes): é a medida de
qualidade da alocação, porque cada conflito é um remanejamento futuro garantido.

Não existe biblioteca Python pronta para esse problema: há apenas código de pesquisa. Para otimização em lote
(por exemplo, reorganizar o pátio à noite), o caminho seria um otimizador genérico como o **Google OR-Tools**.
Para a decisão no portão, que precisa sair em milissegundos, a heurística é o que se usa na prática.

---

## 4. Detalhes técnicos

### 4.1 Arquitetura

| Camada | Tecnologia |
| --- | --- |
| Banco | **PostgreSQL 16**, migrations com **Alembic** |
| API | **Python 3.12 + FastAPI + Pydantic + SQLAlchemy 2**, camadas `routers → services → repositories/models` |
| Front-end | **React 18 (Vite) + Mantine + TanStack Query + Axios** |
| Infra | **Docker Compose**: banco, API, front e, sob demanda, Locust e testes |
| Qualidade | **231 testes** (pytest, 95% de cobertura) e GitHub Actions com Postgres real |

Mais detalhes em [arquitetura.md](arquitetura.md), [modelagem.md](modelagem.md) e [api.md](api.md).

### 4.2 Consistência e concorrência

- Operações críticas são **transacionais**: ou grava tudo, ou nada.
- **Travas pessimistas** (`FOR UPDATE`) na vaga da janela; **restrições no banco** (`UNIQUE`, `CHECK`, `FK`)
  como última linha de defesa.
- Erros sempre no mesmo formato: `{"erro": {"codigo", "mensagem", "detalhes"}}`, com códigos que a tela entende.
- **Pool de conexões configurável** (`DB_POOL_SIZE`, `DB_MAX_OVERFLOW`, padrão 20 + 20), ajustado depois que a
  simulação com 120 usuários esgotou o padrão do SQLAlchemy (5 + 10).

### 4.3 Simulação com robôs: o porto crescendo até "escala Santos"

Robôs escritos com **Locust** usam a API de verdade, com as mesmas regras de um usuário humano:

| Robô | Perfil | O que faz |
| --- | --- | --- |
| Cliente | externo | Agenda entregas e retiradas, às vezes cancela; alterna entre as empresas |
| Portão | operador | Atende os caminhões da janela; remaneja quem está em cima antes de uma saída |
| Pátio | operador | Desce containers de pilhas altas para o chão livre |
| Admin | admin | Mantém janela aberta, cadastra containers, bloqueia e libera |
| Comercial | admin | Traz **empresas e navios novos**, programa escalas, atraca e desatraca navios e **abre blocos** quando o pátio passa de 75% |

O porto **cresce por fases**, com relógio acelerado (1 dia de porto = 1 minuto real, configurável):

| Dia | Fase | Empresas | Navios | Robôs simultâneos |
| --- | --- | --- | --- | --- |
| 0 | Terminal regional | 4 | 4 | 10 |
| 2 | Terminal em expansão | 10 | 8 | 25 |
| 5 | Hub regional | 20 | 14 | 50 |
| 9 | Porto concentrador | 35 | 22 | 80 |
| 14 | Escala Santos | 60 | 35 | 120 |

As empresas (café, açúcar, soja, celulose, suco de laranja, carnes...) e os navios são **fictícios**, gerados com
CNPJ e IMO válidos. Ao final, o simulador confere as **invariantes**: nenhum container flutuando ou em duas
posições e vagas das janelas coerentes.

No monitor do admin aparecem, a cada 2 segundos: empresas, navios, escalas, **TEU no pátio** (20' = 1, 40' = 2),
blocos, ocupação, conflitos de empilhamento, movimentações por minuto e o feed das últimas operações.

### 4.4 Como rodar

```bash
docker compose up --build                          # sistema (o .env é opcional)
docker compose --profile testes run --rm testes     # testes
docker compose --profile simulacao up --build -d    # robôs: painel em http://localhost:8089
```

Login de demonstração: **admin@portoflow.com.br / admin** (operador e clientes também com a senha `admin`).

---

## 5. Conclusão

O PortoFlow cobre o fluxo real de um terminal (agendar, entrar, armazenar, movimentar, bloquear e sair) com
regras de negócio aplicadas **no servidor e no banco**, não só na tela. Os pontos que mais se destacam:

- **Consistência sob concorrência**: a disputa pela última vaga ou pela mesma posição sempre termina com um
  sucesso e um 409, nunca com dado duplicado; isso foi exercitado por robôs, não só por testes unitários.
- **Decisão inteligente no portão**: a sugestão de posição usa a previsão de saída dos navios para reduzir
  remanejamentos, e o monitor mostra o efeito em tempo real.
- **Escala**: a simulação leva o terminal de 4 para 60 empresas e de 10 para 120 usuários simultâneos. Ela
  encontrou dois problemas reais, já corrigidos: o **pool de conexões** esgotado e uma **condição de corrida**
  no pátio (gate-in empilhando sobre um container que estava sendo movido ao mesmo tempo, deixando outro
  "flutuando"). A correção trava a pilha (`SELECT ... FOR UPDATE`) antes de validar.

**Próximos passos:** otimização em lote do pátio com OR-Tools, sugestão de posição também nos remanejamentos,
atualização por eventos (SSE) no lugar da consulta periódica e relatório da simulação salvo a cada rodada.
