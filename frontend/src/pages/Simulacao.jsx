/**
 * Simulação e monitor (admin): números do pátio e feed das movimentações,
 * atualizados a cada 2 s, mais os atalhos para o painel do Locust (robôs) e o Swagger.
 * O botão "Escala Santos" põe o pátio nas dimensões de um terminal de Santos e compara
 * o ritmo da simulação com os números reais do porto.
 */
import { useState } from 'react';
import {
  Accordion,
  Alert,
  Badge,
  Button,
  Code,
  Group,
  List,
  Modal,
  Paper,
  Progress,
  SimpleGrid,
  Stack,
  Switch,
  Table,
  Text,
  Title,
  Tooltip,
} from '@mantine/core';
import { IconApi, IconBuildingWarehouse, IconExternalLink, IconInfoCircle, IconRobot } from '@tabler/icons-react';
import { notifications } from '@mantine/notifications';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { API_URL, api, mensagemErro } from '../api';
import { Cabecalho, Codigo, Estado } from '../components/comuns';
import { STATUS_CONTAINER, fmtDataHora } from '../util/formato';

export const LOCUST_URL = import.meta.env.VITE_LOCUST_URL ?? 'http://localhost:8089';

const TIPO = {
  gate_in: { rotulo: 'Gate-in', cor: 'green' },
  gate_out: { rotulo: 'Gate-out', cor: 'teal' },
  remocao: { rotulo: 'Remoção', cor: 'orange' },
};

export function Numero({ rotulo, valor, detalhe, cor, dica }) {
  const conteudo = (
    <Paper withBorder p="md" radius="md">
      <Text size="xs" c="dimmed" tt="uppercase" fw={600}>
        {rotulo}
      </Text>
      <Text fz={28} fw={700} c={cor}>
        {valor}
      </Text>
      {detalhe && (
        <Text size="xs" c="dimmed">
          {detalhe}
        </Text>
      )}
    </Paper>
  );
  return dica ? (
    <Tooltip label={dica} multiline w={280} withArrow>
      {conteudo}
    </Tooltip>
  ) : (
    conteudo
  );
}

const n = (v) => Number(v).toLocaleString('pt-BR');

/** Botão "Escala Santos" e o comparativo entre o ritmo real do porto e o da simulação. */
function EscalaSantos({ painel }) {
  const qc = useQueryClient();
  const [confirmar, setConfirmar] = useState(false);
  const cenario = useQuery({
    queryKey: ['simulacao', 'cenario'],
    queryFn: () => api.get('/simulacao/cenario').then((r) => r.data),
  });
  const aplicar = useMutation({
    mutationFn: () => api.post('/simulacao/cenario/santos').then((r) => r.data),
    onSuccess: (dados) => {
      notifications.show({
        color: 'green',
        title: 'Pátio em Escala Santos',
        message: [
          dados.blocos_abertos.length
            ? `${dados.blocos_abertos.length} blocos abertos (${n(dados.blocos_abertos.length * 600)} posições)`
            : 'O pátio já estava nas dimensões de Santos',
          dados.carga_inicial &&
            `${n(dados.carga_inicial.inseridos)} containers postos, pátio com ${String(dados.carga_inicial.ocupacao_pct).replace('.', ',')}%`,
        ]
          .filter(Boolean)
          .join('; '),
      });
      qc.invalidateQueries({ queryKey: ['simulacao'] });
      qc.invalidateQueries({ queryKey: ['patio'] });
      qc.invalidateQueries({ queryKey: ['monitor'] });
      setConfirmar(false);
    },
    onError: (e) => notifications.show({ color: 'red', title: 'Não aplicado', message: mensagemErro(e) }),
  });

  const c = cenario.data;
  if (!c) return null;
  const ref = c.referencia;
  const t = c.terminal;
  const santos = c.cenario === 'santos';
  const portaoMin = painel ? painel.movimentacoes_ultimo_minuto.gate_in + painel.movimentacoes_ultimo_minuto.gate_out : 0;
  const santosMin = ref.containers_dia / 1440;

  return (
    <Paper withBorder p="md" radius="md" mb="md">
      <Group justify="space-between" mb="xs">
        <div>
          <Group gap="xs">
            <Title order={4}>Escala do porto</Title>
            <Badge color={santos ? 'teal' : 'gray'} variant="light">
              {santos ? 'Escala Santos' : 'Crescimento por fases'}
            </Badge>
          </Group>
          <Text size="sm" c="dimmed">
            {santos
              ? `${t.nome}: ${c.blocos_santos.length} blocos de RTG (${t.bloco.fileiras} fileiras × ${t.bloco.pilhas} pilhas de 40' × ${t.bloco.alturas} alturas), cais de ${n(t.cais_m)} m.`
              : 'O porto começa regional e cresce por fases. Use o botão para ir direto às dimensões de um terminal de Santos.'}
          </Text>
        </div>
        <Button
          leftSection={<IconBuildingWarehouse size={18} />}
          color="teal"
          variant={santos ? 'light' : 'filled'}
          onClick={() => setConfirmar(true)}
          disabled={santos}
        >
          {santos ? 'Pátio já em Escala Santos' : 'Escala Santos'}
        </Button>
      </Group>

      <SimpleGrid cols={{ base: 2, md: 4 }}>
        <Numero
          rotulo="TEU por dia em Santos"
          valor={`~${n(ref.teu_dia)}`}
          detalhe={`${n(ref.teu_ano / 1e6)} milhões de TEU em ${ref.ano}`}
          dica="Autoridade Portuária de Santos: 5,9 milhões de TEU em 2025 (+7,7%), dividido por 365 dias."
        />
        <Numero
          rotulo="Contêineres por dia"
          valor={`~${n(ref.containers_dia)}`}
          detalhe={`≈ ${santosMin.toFixed(1).replace('.', ',')} por minuto, 24 h por dia`}
          dica={`Estimativa: TEU/dia dividido por ${String(ref.teu_por_container).replace('.', ',')} TEU por contêiner (mistura de 20' e 40').`}
        />
        <Numero
          rotulo="Navios por dia"
          valor={`~${String(ref.navios_dia).replace('.', ',')}`}
          detalhe={`${n(ref.atracacoes_ano)} atracações em ${ref.ano} (todas as cargas)`}
        />
        <Numero
          rotulo="Caminhões por dia"
          valor={`até ${n(ref.caminhoes_dia_pico)}`}
          detalhe="no pico da safra, todo o porto, com agendamento obrigatório"
        />
      </SimpleGrid>

      {painel && (
        <Text size="sm" mt="sm">
          Agora na simulação: <b>{portaoMin}</b> contêineres pelo portão no último minuto real. Santos inteiro, em tempo
          real, passa ~{santosMin.toFixed(0)} por minuto; um terminal do porte de {n(t.capacidade_teu_ano / 1e6)} milhão
          de TEU/ano, ~{((t.capacidade_teu_ano / 365 / ref.teu_por_container) / 1440).toFixed(1).replace('.', ',')}. Com o relógio
          acelerado (1 dia de porto = 1 min), acompanhar esse terminal exigiria ~
          {n(Math.round(t.capacidade_teu_ano / 365 / ref.teu_por_container))} por minuto: a distância entre os dois números é
          o quanto a API ainda precisa escalar.
        </Text>
      )}

      <Modal opened={confirmar} onClose={() => setConfirmar(false)} title="Pátio em Escala Santos" size="lg">
        <Stack>
          <Text size="sm">Abre os blocos que faltam para o pátio ter as dimensões de um terminal de Santos:</Text>
          <List size="sm" spacing={4}>
            <List.Item>
              {t.blocos} blocos de RTG de {t.bloco.fileiras} × {t.bloco.pilhas} × {t.bloco.alturas} ={' '}
              <b>{n(t.blocos * t.bloco.fileiras * t.bloco.pilhas * t.bloco.alturas)} posições</b> (~
              {n(t.blocos * t.bloco.fileiras * t.bloco.pilhas * 2)} TEU no chão, até 5 de altura)
            </List.Item>
            {t.ocupacao_inicial_pct > 0 && (
              <List.Item>
                Pátio já começa <b>{t.ocupacao_inicial_pct}% cheio</b> (~
                {n(Math.round((t.blocos * t.bloco.fileiras * t.bloco.pilhas * t.bloco.alturas * t.ocupacao_inicial_pct) / 100))}{' '}
                containers), em pilhas de alturas variadas e arrumado por ETD: quem sai antes fica em cima
              </List.Item>
            )}
            <List.Item>
              Área de ~{n(t.area_m2)} m² e cais de {n(t.cais_m)} m com {t.bercos} berços, como os terminais de contêineres
              da cidade
            </List.Item>
            <List.Item>
              Os robôs passam a buscar direto as metas de Santos (60 empresas, 35 navios e mais robôs) em vez de crescer por
              fases
            </List.Item>
          </List>
          <Alert color="yellow" variant="light">
            Não dá para desfazer pelo sistema: blocos e containers ficam no pátio. Para voltar ao crescimento por fases, recrie o banco
            (<Code>docker compose down -v</Code>).
          </Alert>
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setConfirmar(false)}>
              Cancelar
            </Button>
            <Button color="teal" loading={aplicar.isPending} onClick={() => aplicar.mutate()}>
              Aplicar Escala Santos
            </Button>
          </Group>
        </Stack>
      </Modal>
    </Paper>
  );
}

function Feed({ eventos }) {
  return (
    <Table.ScrollContainer minWidth={640}>
      <Table striped highlightOnHover verticalSpacing={4}>
        <Table.Thead>
          <Table.Tr>
            <Table.Th>Quando</Table.Th>
            <Table.Th>Tipo</Table.Th>
            <Table.Th>Container</Table.Th>
            <Table.Th>De → Para</Table.Th>
            <Table.Th>Usuário</Table.Th>
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {eventos.map((e) => (
            <Table.Tr key={e.id}>
              <Table.Td>
                <Text size="sm">{fmtDataHora(e.criado_em)}</Text>
              </Table.Td>
              <Table.Td>
                <Badge variant="light" color={TIPO[e.tipo]?.cor}>
                  {TIPO[e.tipo]?.rotulo ?? e.tipo}
                </Badge>
              </Table.Td>
              <Table.Td>
                <Codigo>{e.container}</Codigo>
              </Table.Td>
              <Table.Td>
                <Text size="sm">
                  {e.origem ?? 'portão'} → {e.destino ?? 'portão'}
                </Text>
              </Table.Td>
              <Table.Td>
                <Text size="sm" truncate maw={180}>
                  {e.usuario}
                </Text>
              </Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
    </Table.ScrollContainer>
  );
}

export default function Simulacao() {
  const [aoVivo, setAoVivo] = useState(true);
  const consulta = useQuery({
    queryKey: ['monitor', 'painel'],
    queryFn: () => api.get('/monitor/painel', { params: { eventos: 25 } }).then((r) => r.data),
    refetchInterval: aoVivo ? 2000 : false,
  });
  const p = consulta.data;

  return (
    <>
      <Cabecalho titulo="Simulação e monitor" descricao="Operação do terminal ao vivo e robôs de carga (Locust)">
        <Button
          component="a"
          href={LOCUST_URL}
          target="_blank"
          rel="noreferrer"
          leftSection={<IconRobot size={18} />}
          rightSection={<IconExternalLink size={14} />}
        >
          Painel do Locust
        </Button>
        <Button
          component="a"
          href={`${API_URL}/docs`}
          target="_blank"
          rel="noreferrer"
          variant="default"
          leftSection={<IconApi size={18} />}
          rightSection={<IconExternalLink size={14} />}
        >
          Swagger da API
        </Button>
      </Cabecalho>

      <Alert variant="light" icon={<IconInfoCircle />} mb="md" title="Como rodar os robôs">
        <Text size="sm">
          Suba o Locust com <Code>docker compose --profile simulacao up -d</Code>, abra o painel, escolha quantos
          robôs e clique em <b>Start</b>. Os números abaixo e o mapa do Pátio se atualizam sozinhos enquanto eles
          trabalham. Ao parar, o Locust confere as invariantes do pátio e das janelas no log do container.
        </Text>
      </Alert>

      <EscalaSantos painel={p} />

      <Group justify="space-between" mb="xs">
        <Title order={4}>Agora no terminal</Title>
        <Group gap="xs">
          {p && (
            <Text size="xs" c="dimmed">
              Atualizado às {fmtDataHora(p.gerado_em)}
            </Text>
          )}
          <Switch label="Ao vivo" checked={aoVivo} onChange={(e) => setAoVivo(e.currentTarget.checked)} />
        </Group>
      </Group>

      <Estado consulta={consulta}>
        {p && (
          <Stack gap="lg">
            <SimpleGrid cols={{ base: 2, sm: 3, md: 5 }}>
              <Numero rotulo="Empresas" valor={p.porto.clientes} detalhe="clientes ativos" />
              <Numero rotulo="Navios" valor={p.porto.navios} detalhe="na frota que escala aqui" />
              <Numero
                rotulo="Escalas"
                valor={p.porto.escalas.atracada}
                detalhe={`atracadas · ${p.porto.escalas.prevista} previstas · ${p.porto.escalas.encerrada} partiram`}
              />
              <Numero
                rotulo="TEU no pátio"
                valor={p.patio.teu.toLocaleString('pt-BR')}
                detalhe="20' = 1 TEU, 40' = 2 TEU"
                dica="TEU (twenty-foot equivalent unit) é a medida de volume dos portos de contêineres."
              />
              <Numero
                rotulo="Blocos do pátio"
                valor={p.patio.blocos}
                detalhe={`${p.patio.posicoes.toLocaleString('pt-BR')} posições`}
                dica="A simulação abre um bloco novo quando a ocupação passa de 75%."
              />
            </SimpleGrid>

            <SimpleGrid cols={{ base: 2, md: 4 }}>
              <Paper withBorder p="md" radius="md">
                <Text size="xs" c="dimmed" tt="uppercase" fw={600}>
                  Ocupação do pátio
                </Text>
                <Text fz={28} fw={700}>
                  {p.patio.ocupacao_pct}%
                </Text>
                <Progress value={p.patio.ocupacao_pct} mt={4} aria-label="Ocupação do pátio" />
                <Text size="xs" c="dimmed" mt={4}>
                  {p.patio.ocupadas} de {p.patio.posicoes} posições
                </Text>
              </Paper>
              <Numero
                rotulo="Conflitos de empilhamento"
                valor={p.patio.conflitos_empilhamento}
                cor={p.patio.conflitos_empilhamento ? 'orange' : 'green'}
                detalhe="remanejamentos futuros garantidos"
                dica="Containers que estão em cima de outro cujo navio sai antes. Cada um terá de ser movido para liberar o de baixo. A sugestão de posição do portão tenta manter este número em zero."
              />
              <Numero rotulo="Agendamentos confirmados" valor={p.agendamentos_confirmados} />
              <Numero rotulo="Bloqueados no pátio" valor={p.patio.bloqueados} cor={p.patio.bloqueados ? 'red' : undefined} />
            </SimpleGrid>

            <SimpleGrid cols={{ base: 1, sm: 2 }}>
              <Paper withBorder p="md" radius="md">
                <Text fw={600} mb="xs">
                  Containers por status
                </Text>
                <Group gap="xs">
                  {Object.entries(p.containers).map(([status, qtd]) => (
                    <Badge key={status} size="lg" variant="light" color={STATUS_CONTAINER[status]?.cor}>
                      {STATUS_CONTAINER[status]?.rotulo ?? status}: {qtd}
                    </Badge>
                  ))}
                </Group>
              </Paper>
              <Paper withBorder p="md" radius="md">
                <Text fw={600} mb="xs">
                  Movimentações (último minuto · total)
                </Text>
                <Group gap="xs">
                  {Object.entries(TIPO).map(([tipo, { rotulo, cor }]) => (
                    <Badge key={tipo} size="lg" variant="light" color={cor}>
                      {rotulo}: {p.movimentacoes_ultimo_minuto[tipo]} · {p.movimentacoes_total[tipo]}
                    </Badge>
                  ))}
                </Group>
              </Paper>
            </SimpleGrid>

            <Paper withBorder p="md" radius="md">
              <Text fw={600} mb="xs">
                Últimas movimentações
              </Text>
              <Estado consulta={consulta} vazio={!p.eventos.length} mensagemVazia="Nenhuma movimentação ainda.">
                <Feed eventos={p.eventos} />
              </Estado>
            </Paper>
          </Stack>
        )}
      </Estado>

      <Accordion variant="contained" mt="lg">
        <Accordion.Item value="locust">
          <Accordion.Control icon={<IconRobot size={18} />}>Painel do Locust aqui dentro</Accordion.Control>
          <Accordion.Panel>
            <Text size="sm" c="dimmed" mb="xs">
              Se aparecer em branco ou com erro, o Locust não está rodando: suba com o comando acima ou use o botão
              “Painel do Locust”.
            </Text>
            <iframe
              title="Painel do Locust"
              src={LOCUST_URL}
              style={{ width: '100%', height: 720, border: 0, borderRadius: 8 }}
            />
          </Accordion.Panel>
        </Accordion.Item>
      </Accordion>
    </>
  );
}
