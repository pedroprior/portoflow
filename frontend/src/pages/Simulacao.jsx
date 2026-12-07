/**
 * Simulação e monitor (admin): números do pátio e feed das movimentações,
 * atualizados a cada 2 s, mais os atalhos para o painel do Locust (robôs) e o Swagger.
 */
import { useState } from 'react';
import {
  Accordion,
  Alert,
  Badge,
  Button,
  Code,
  Group,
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
import { IconApi, IconExternalLink, IconInfoCircle, IconRobot } from '@tabler/icons-react';
import { useQuery } from '@tanstack/react-query';
import { API_URL, api } from '../api';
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
