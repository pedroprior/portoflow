/**
 * Painel do administrador: indicadores do terminal, pátio em 3D e o que pede atenção
 * (próximas partidas, conflitos de empilhamento, bloqueios, ocupação por bloco).
 * Atualiza sozinho a cada 3 s.
 */
import { Suspense, lazy, useMemo, useState } from 'react';
import {
  Badge,
  Button,
  Group,
  Loader,
  Paper,
  Progress,
  RingProgress,
  SimpleGrid,
  Stack,
  Switch,
  Table,
  Text,
  Title,
} from '@mantine/core';
import { IconBuildingWarehouse, IconRobot } from '@tabler/icons-react';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../api';
import { Cabecalho, Estado } from '../components/comuns';
import { STATUS_CONTAINER, fmtDataHora } from '../util/formato';
import { Numero } from './Simulacao';

// three.js só carrega quando a vista 3D aparece (bundle principal fica leve)
const Patio3D = lazy(() => import('../components/Patio3D'));

const TIPO_MOV = {
  gate_in: { rotulo: 'Gate-in', cor: 'green' },
  gate_out: { rotulo: 'Gate-out', cor: 'teal' },
  remocao: { rotulo: 'Remanejamento', cor: 'orange' },
};

function corOcupacao(pct) {
  if (pct >= 90) return 'red';
  if (pct >= 75) return 'orange';
  return 'blue';
}

/** Navios com carga no pátio, de quem sai primeiro para quem sai por último. */
function partidas(posicoes) {
  const porEscala = {};
  for (const p of posicoes) {
    const c = p.container;
    if (!c) continue;
    const e = (porEscala[c.escala_id] ??= { escala_id: c.escala_id, navio: c.navio, etd: c.etd, total: 0, teu: 0, conflitos: 0, bloqueados: 0, blocos: new Set() });
    e.total += 1;
    e.teu += c.tamanho === 40 ? 2 : 1;
    if (c.conflito) e.conflitos += 1;
    if (c.bloqueado) e.bloqueados += 1;
    e.blocos.add(p.bloco);
  }
  return Object.values(porEscala).sort((a, b) => new Date(a.etd) - new Date(b.etd));
}

function porBloco(posicoes) {
  const b = {};
  for (const p of posicoes) {
    const d = (b[p.bloco] ??= { bloco: p.bloco, total: 0, ocupadas: 0 });
    d.total += 1;
    if (p.ocupada) d.ocupadas += 1;
  }
  return Object.values(b).sort((x, y) => x.bloco.length - y.bloco.length || x.bloco.localeCompare(y.bloco));
}

export default function Painel() {
  const [aoVivo, setAoVivo] = useState(true);
  const navegar = useNavigate();
  const intervalo = aoVivo ? 3000 : false;

  const painel = useQuery({
    queryKey: ['monitor', 'painel', 'admin'],
    queryFn: () => api.get('/monitor/painel', { params: { eventos: 1 } }).then((r) => r.data),
    refetchInterval: intervalo,
  });
  const mapa = useQuery({
    queryKey: ['patio', 'mapa'],
    queryFn: () => api.get('/patio/posicoes').then((r) => r.data),
    refetchInterval: intervalo,
  });

  const p = painel.data;
  const posicoes = mapa.data ?? [];
  const navios = useMemo(() => partidas(posicoes), [posicoes]);
  const blocos = useMemo(() => porBloco(posicoes), [posicoes]);
  const agora = Date.now();
  const proximas = navios.filter((n) => new Date(n.etd).getTime() >= agora).slice(0, 8);
  const atrasados = navios.filter((n) => new Date(n.etd).getTime() < agora);
  const totalMov = p ? Object.values(p.movimentacoes_ultimo_minuto).reduce((a, b) => a + b, 0) : 0;

  return (
    <>
      <Cabecalho titulo="Painel" descricao="Visão geral do terminal, ao vivo">
        <Switch label="Ao vivo" checked={aoVivo} onChange={(e) => setAoVivo(e.currentTarget.checked)} />
        <Button component={Link} to="/simulacao" variant="default" leftSection={<IconRobot size={18} />}>
          Simulação
        </Button>
        <Button component={Link} to="/patio" variant="default" leftSection={<IconBuildingWarehouse size={18} />}>
          Pátio
        </Button>
      </Cabecalho>

      <Estado consulta={painel}>
        {p && (
          <Stack gap="md">
            <SimpleGrid cols={{ base: 2, sm: 3, lg: 6 }}>
              <Paper withBorder p="md" radius="md">
                <Group wrap="nowrap" gap="sm">
                  <RingProgress
                    size={64}
                    thickness={7}
                    roundCaps
                    sections={[{ value: p.patio.ocupacao_pct, color: corOcupacao(p.patio.ocupacao_pct) }]}
                    aria-label="Ocupação do pátio"
                  />
                  <div>
                    <Text size="xs" c="dimmed" tt="uppercase" fw={600}>
                      Ocupação
                    </Text>
                    <Text fz={24} fw={700}>
                      {p.patio.ocupacao_pct}%
                    </Text>
                    <Text size="xs" c="dimmed">
                      {p.patio.ocupadas.toLocaleString('pt-BR')} / {p.patio.posicoes.toLocaleString('pt-BR')}
                    </Text>
                  </div>
                </Group>
              </Paper>
              <Numero rotulo="TEU no pátio" valor={p.patio.teu.toLocaleString('pt-BR')} detalhe={`${p.patio.blocos} blocos`} />
              <Numero
                rotulo="Navios atracados"
                valor={p.porto.escalas.atracada}
                detalhe={`${p.porto.escalas.prevista} previstos · ${p.porto.navios} na frota`}
              />
              <Numero
                rotulo="Movimentos/min"
                valor={totalMov}
                detalhe={Object.entries(TIPO_MOV)
                  .map(([t, { rotulo }]) => `${rotulo} ${p.movimentacoes_ultimo_minuto[t]}`)
                  .join(' · ')}
              />
              <Numero
                rotulo="Conflitos de pilha"
                valor={p.patio.conflitos_empilhamento}
                cor={p.patio.conflitos_empilhamento ? 'orange' : 'green'}
                detalhe="remanejamentos futuros"
                dica="Containers em cima de outro cujo navio sai antes. No 3D, modo Alertas, aparecem em laranja."
              />
              <Numero
                rotulo="Bloqueados"
                valor={p.patio.bloqueados}
                cor={p.patio.bloqueados ? 'red' : undefined}
                detalhe={`${p.agendamentos_confirmados} agendamentos confirmados`}
              />
            </SimpleGrid>

            <Estado consulta={mapa} vazio={!posicoes.length} mensagemVazia="Nenhuma posição de pátio cadastrada.">
              <Suspense fallback={<Loader m="xl" />}>
                <Patio3D
                  posicoes={posicoes}
                  altura={600}
                  aoClicarPilha={(pilha) => navegar('/patio', { state: { pilha } })}
                />
              </Suspense>
            </Estado>

            <SimpleGrid cols={{ base: 1, lg: 2 }}>
              <Paper withBorder p="md" radius="md">
                <Group justify="space-between" mb="xs">
                  <Title order={4}>Próximas partidas</Title>
                  {atrasados.length > 0 && (
                    <Badge color="red" variant="light">
                      {atrasados.length} navio(s) já partiram com carga no pátio
                    </Badge>
                  )}
                </Group>
                <Table.ScrollContainer minWidth={480}>
                  <Table verticalSpacing={4} striped>
                    <Table.Thead>
                      <Table.Tr>
                        <Table.Th>Navio</Table.Th>
                        <Table.Th>Sai</Table.Th>
                        <Table.Th ta="right">Containers</Table.Th>
                        <Table.Th ta="right">TEU</Table.Th>
                        <Table.Th>Blocos</Table.Th>
                        <Table.Th>Atenção</Table.Th>
                      </Table.Tr>
                    </Table.Thead>
                    <Table.Tbody>
                      {proximas.map((n) => (
                        <Table.Tr key={n.escala_id}>
                          <Table.Td>
                            <Text size="sm" truncate maw={160}>
                              {n.navio}
                            </Text>
                          </Table.Td>
                          <Table.Td>
                            <Text size="sm">{fmtDataHora(n.etd)}</Text>
                          </Table.Td>
                          <Table.Td ta="right">{n.total}</Table.Td>
                          <Table.Td ta="right">{n.teu}</Table.Td>
                          <Table.Td>
                            <Text size="sm">{[...n.blocos].sort().join(', ')}</Text>
                          </Table.Td>
                          <Table.Td>
                            <Group gap={4}>
                              {n.bloqueados > 0 && (
                                <Badge size="sm" color="red" variant="light">
                                  {n.bloqueados} bloq.
                                </Badge>
                              )}
                              {n.blocos.size > 2 && (
                                <Badge size="sm" color="yellow" variant="light">
                                  espalhado
                                </Badge>
                              )}
                            </Group>
                          </Table.Td>
                        </Table.Tr>
                      ))}
                      {!proximas.length && (
                        <Table.Tr>
                          <Table.Td colSpan={6}>
                            <Text size="sm" c="dimmed">
                              Nenhum navio com carga no pátio.
                            </Text>
                          </Table.Td>
                        </Table.Tr>
                      )}
                    </Table.Tbody>
                  </Table>
                </Table.ScrollContainer>
              </Paper>

              <Stack gap="md">
                <Paper withBorder p="md" radius="md">
                  <Title order={4} mb="xs">
                    Ocupação por bloco
                  </Title>
                  <Stack gap={6}>
                    {blocos.map((b) => {
                      const pct = Math.round((100 * b.ocupadas) / b.total);
                      return (
                        <Group key={b.bloco} gap="sm" wrap="nowrap">
                          <Text size="sm" fw={600} w={28}>
                            {b.bloco}
                          </Text>
                          <Progress value={pct} color={corOcupacao(pct)} style={{ flex: 1 }} aria-label={`Bloco ${b.bloco}`} />
                          <Text size="xs" c="dimmed" w={110} ta="right">
                            {pct}% · {b.ocupadas}/{b.total}
                          </Text>
                        </Group>
                      );
                    })}
                  </Stack>
                </Paper>
                <Paper withBorder p="md" radius="md">
                  <Title order={4} mb="xs">
                    Containers por status
                  </Title>
                  <Group gap="xs">
                    {Object.entries(p.containers).map(([status, qtd]) => (
                      <Badge key={status} size="lg" variant="light" color={STATUS_CONTAINER[status]?.cor}>
                        {STATUS_CONTAINER[status]?.rotulo ?? status}: {qtd.toLocaleString('pt-BR')}
                      </Badge>
                    ))}
                  </Group>
                  <Text size="xs" c="dimmed" mt="xs">
                    {p.porto.clientes} empresas ativas · total de movimentos:{' '}
                    {Object.entries(TIPO_MOV)
                      .map(([t, { rotulo }]) => `${rotulo} ${p.movimentacoes_total[t].toLocaleString('pt-BR')}`)
                      .join(' · ')}
                  </Text>
                </Paper>
              </Stack>
            </SimpleGrid>
          </Stack>
        )}
      </Estado>
    </>
  );
}
