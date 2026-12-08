/**
 * Pátio em 3D com navegação de mapa: vista isométrica fixa (sem girar livre).
 * - Arrastar move o mapa, roda/botões dão zoom.
 * - Girar só em passos de 90° pelos botões.
 * - Clicar no nome de um bloco (ou nos chips) aproxima nele; "Ver tudo" volta.
 * Cada container é uma caixa na posição real (bloco, fileira, pilha, altura), num único
 * InstancedMesh: aguenta milhares de containers. Clique num container abre a pilha.
 *
 * Layout "Terminal Santos": tudo em metros, na escala real de um terminal de contêineres de
 * Santos. Blocos de RTG em 3 colunas paralelas ao cais (ruas de 30 m entre colunas, faixa de
 * 12 m entre blocos), cais de 1.100 m com 3 berços, navios de 366 m atracados (escalas
 * "atracada"), portêineres (STS) e o gate no fundo. Blocos que faltam para chegar aos 30 de
 * um terminal de Santos aparecem só como contorno: dá a noção de quanto o pátio ainda cresce.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import { Html, MapControls, OrthographicCamera } from '@react-three/drei';
import * as THREE from 'three';
import { ActionIcon, Badge, Box, Button, Group, Paper, SegmentedControl, Stack, Text, Tooltip } from '@mantine/core';
import { IconFocusCentered, IconRotate2, IconRotateClockwise2, IconZoomIn, IconZoomOut } from '@tabler/icons-react';
import { fmtDataHora } from '../util/formato';

// Medidas reais de container (m) e o passo entre posições do pátio
const COMPRIMENTO = { 20: 6.06, 40: 12.19 };
const LARGURA = 2.44;
const ALTURA = 2.59;
const PASSO_PILHA = 13.4; // ao longo do comprimento (cabe um 40')
const PASSO_FILEIRA = 3.1;
const VAO_BLOCOS = 16;
const BLOCOS_POR_LINHA = 3;
const ELEVACAO = Math.atan(1 / Math.SQRT2); // ângulo isométrico clássico (~35°)
const DISTANCIA = 2500; // câmera ortográfica: a distância só afeta o recorte

// Terminal Santos (m)
const SANTOS = {
  colunas: 3,
  blocos: 30,
  bloco: { fileiras: 6, pilhas: 20 },
  ruaColunas: 30, // rua entre colunas de blocos (caminhões e RTG trocando de bloco)
  faixaBlocos: 12, // entre blocos vizinhos da mesma coluna
  cais: 1100,
  bercos: 3,
  retroCais: 90, // faixa do cais (portêineres + caminhões internos) entre a água e o pátio
  navio: { comprimento: 366, boca: 51 }, // porta-contêineres de ~14 mil TEU
};

export const LAYOUTS = [
  { value: 'compacto', label: 'Compacto' },
  { value: 'santos', label: 'Terminal Santos (escala real)' },
];

export const MODOS_COR = [
  { value: 'etd', label: 'Saída do navio' },
  { value: 'alertas', label: 'Alertas' },
  { value: 'navio', label: 'Navio' },
  { value: 'cliente', label: 'Cliente' },
];

const COR = {
  neutro: new THREE.Color('#8fa3bf'),
  bloqueado: new THREE.Color('#e03131'),
  conflito: new THREE.Color('#f76707'),
  perigoso: new THREE.Color('#fab005'),
  partiu: new THREE.Color('#868e96'),
  destaque: new THREE.Color('#ffffff'),
  sobre: new THREE.Color('#74c0fc'),
};

function hash(texto) {
  let h = 0;
  for (const ch of String(texto)) h = (h * 31 + ch.charCodeAt(0)) | 0;
  return Math.abs(h);
}

const corCategoria = (chave) => new THREE.Color().setHSL((hash(chave) % 360) / 360, 0.62, 0.55);

/** Vermelho = navio sai já, verde = sai daqui a muito tempo (relativo ao que está no pátio). */
function corEtd(etd, menor, maior) {
  const t = new Date(etd).getTime();
  if (t < Date.now()) return COR.partiu;
  const f = maior > menor ? (t - menor) / (maior - menor) : 1;
  return new THREE.Color().setHSL((f * 120) / 360, 0.7, 0.5);
}

function corDo(c, modo, faixaEtd) {
  if (modo === 'alertas') {
    if (c.bloqueado) return COR.bloqueado;
    if (c.conflito) return COR.conflito;
    if (c.perigoso) return COR.perigoso;
    return COR.neutro;
  }
  if (modo === 'navio') return corCategoria(c.escala_id);
  if (modo === 'cliente') return corCategoria(c.cliente);
  return corEtd(c.etd, ...faixaEtd);
}

/** Textura de chapa de container: corrugado vertical e moldura escura (multiplica a cor da instância). */
function texturaChapa() {
  const tela = document.createElement('canvas');
  tela.width = 256;
  tela.height = 128;
  const g = tela.getContext('2d');
  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, 256, 128);
  for (let x = 10; x < 246; x += 8) {
    g.fillStyle = '#d9d9d9';
    g.fillRect(x, 8, 3, 112);
  }
  g.strokeStyle = '#2b2b2b';
  g.lineWidth = 8;
  g.strokeRect(0, 0, 256, 128);
  const t = new THREE.CanvasTexture(tela);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}

/** Onde fica cada bloco no chão. "santos": grade de 3 colunas paralelas ao cais, em metros reais. */
function layoutBlocos(posicoes, estilo = 'compacto') {
  if (estilo === 'santos') return layoutSantos(posicoes);
  const dims = {};
  for (const p of posicoes) {
    const d = (dims[p.bloco] ??= { fileiras: 0, pilhas: 0, ocupadas: 0, total: 0 });
    d.fileiras = Math.max(d.fileiras, p.fileira);
    d.pilhas = Math.max(d.pilhas, p.pilha);
    d.total += 1;
    if (p.ocupada) d.ocupadas += 1;
  }
  const nomes = Object.keys(dims).sort((a, b) => a.length - b.length || a.localeCompare(b));
  const blocos = {};
  let x = 0;
  let z = 0;
  let profundidadeLinha = 0;
  nomes.forEach((nome, i) => {
    if (i && i % BLOCOS_POR_LINHA === 0) {
      x = 0;
      z += profundidadeLinha + VAO_BLOCOS;
      profundidadeLinha = 0;
    }
    const d = dims[nome];
    const largura = d.pilhas * PASSO_PILHA;
    const profundidade = d.fileiras * PASSO_FILEIRA;
    blocos[nome] = { ...d, nome, x, z, largura, profundidade };
    x += largura + VAO_BLOCOS;
    profundidadeLinha = Math.max(profundidadeLinha, profundidade);
  });
  const xs = Object.values(blocos).map((b) => b.x + b.largura);
  const zs = Object.values(blocos).map((b) => b.z + b.profundidade);
  return { blocos, largura: Math.max(0, ...xs), profundidade: Math.max(0, ...zs) };
}

function dimensoes(posicoes) {
  const dims = {};
  for (const p of posicoes) {
    const d = (dims[p.bloco] ??= { fileiras: 0, pilhas: 0, ocupadas: 0, total: 0 });
    d.fileiras = Math.max(d.fileiras, p.fileira);
    d.pilhas = Math.max(d.pilhas, p.pilha);
    d.total += 1;
    if (p.ocupada) d.ocupadas += 1;
  }
  return dims;
}

function layoutSantos(posicoes) {
  const dims = dimensoes(posicoes);
  const nomes = Object.keys(dims).sort((a, b) => a.length - b.length || a.localeCompare(b));
  const slotL = Math.max(SANTOS.bloco.pilhas, ...nomes.map((n) => dims[n].pilhas)) * PASSO_PILHA;
  const slotP = Math.max(SANTOS.bloco.fileiras, ...nomes.map((n) => dims[n].fileiras)) * PASSO_FILEIRA;
  const slots = Math.max(SANTOS.blocos, nomes.length);
  const larguraPatio = SANTOS.colunas * slotL + (SANTOS.colunas - 1) * SANTOS.ruaColunas;
  const x0 = Math.max(0, (SANTOS.cais - larguraPatio) / 2); // pátio centrado no cais
  const lugar = (i) => ({
    x: x0 + (i % SANTOS.colunas) * (slotL + SANTOS.ruaColunas),
    z: Math.floor(i / SANTOS.colunas) * (slotP + SANTOS.faixaBlocos),
  });
  const blocos = {};
  nomes.forEach((nome, i) => {
    const d = dims[nome];
    blocos[nome] = { ...d, nome, ...lugar(i), largura: d.pilhas * PASSO_PILHA, profundidade: d.fileiras * PASSO_FILEIRA };
  });
  // Blocos que um terminal de Santos teria e este pátio ainda não tem: só o contorno
  const planejados = Array.from({ length: slots - nomes.length }, (_, k) => ({
    ...lugar(nomes.length + k),
    largura: SANTOS.bloco.pilhas * PASSO_PILHA,
    profundidade: SANTOS.bloco.fileiras * PASSO_FILEIRA,
  }));
  const linhas = Math.ceil(slots / SANTOS.colunas);
  const profundidade = linhas * slotP + (linhas - 1) * SANTOS.faixaBlocos;
  return {
    blocos,
    planejados,
    largura: Math.max(SANTOS.cais, larguraPatio),
    profundidade,
    santos: true,
  };
}

/** Água, cais com berços, navios atracados, portêineres e gate: o entorno do pátio na escala real. */
function TerminalSantos({ largura, profundidade, navios, planejados }) {
  const zCais = -SANTOS.retroCais; // linha d'água
  const berco = SANTOS.cais / SANTOS.bercos;
  const xCais = (largura - SANTOS.cais) / 2;
  return (
    <>
      {/* água do estuário */}
      <mesh rotation-x={-Math.PI / 2} position={[largura / 2, -0.6, zCais - 400]}>
        <planeGeometry args={[largura + 1600, 800]} />
        <meshStandardMaterial color="#1f4e6b" roughness={0.35} />
      </mesh>
      {/* faixa do cais */}
      <mesh rotation-x={-Math.PI / 2} position={[largura / 2, 0.005, zCais / 2]} receiveShadow>
        <planeGeometry args={[SANTOS.cais, SANTOS.retroCais]} />
        <meshStandardMaterial color="#5a6069" />
      </mesh>
      <Html position={[xCais + SANTOS.cais / 2, 0.2, zCais / 2]} center zIndexRange={[10, 0]}>
        <span className="rotulo-terminal">Cais de {SANTOS.cais.toLocaleString('pt-BR')} m · {SANTOS.bercos} berços</span>
      </Html>
      {Array.from({ length: SANTOS.bercos }, (_, i) => {
        const cx = xCais + berco * (i + 0.5);
        const navio = navios[i];
        return (
          <group key={i}>
            {/* marca do berço */}
            <mesh rotation-x={-Math.PI / 2} position={[xCais + berco * i, 0.03, zCais / 2]}>
              <planeGeometry args={[0.8, SANTOS.retroCais]} />
              <meshBasicMaterial color="#f1f3f5" />
            </mesh>
            {navio && <Navio cx={cx} z={zCais - SANTOS.navio.boca / 2 - 4} nome={navio} />}
            {/* portêineres (STS): 3 por berço */}
            {[-0.3, 0, 0.3].map((f) => (
              <Porteiner key={f} x={cx + f * SANTOS.navio.comprimento} z={zCais + 18} />
            ))}
          </group>
        );
      })}
      {/* blocos planejados (contorno) */}
      {planejados.map((b, i) => (
        <mesh key={i} rotation-x={-Math.PI / 2} position={[b.x + b.largura / 2, 0.02, b.z + b.profundidade / 2]}>
          <planeGeometry args={[b.largura, b.profundidade]} />
          <meshBasicMaterial color="#5c6470" transparent opacity={0.35} />
        </mesh>
      ))}
      {/* gate de caminhões no fundo do terminal */}
      <mesh position={[largura / 2, 3, profundidade + 45]} castShadow>
        <boxGeometry args={[160, 6, 14]} />
        <meshStandardMaterial color="#c9a227" />
      </mesh>
      <Html position={[largura / 2, 8, profundidade + 45]} center zIndexRange={[10, 0]}>
        <span className="rotulo-terminal">Gate · caminhões agendados</span>
      </Html>
    </>
  );
}

function Navio({ cx, z, nome }) {
  const { comprimento, boca } = SANTOS.navio;
  return (
    <group position={[cx, 0, z]}>
      <mesh position={[0, 4, 0]} castShadow>
        <boxGeometry args={[comprimento, 14, boca]} />
        <meshStandardMaterial color="#26313d" />
      </mesh>
      {/* carga no convés */}
      <mesh position={[-15, 16, 0]} castShadow>
        <boxGeometry args={[comprimento * 0.78, 10, boca * 0.92]} />
        <meshStandardMaterial color="#9c5b3b" />
      </mesh>
      {/* superestrutura (ponte) */}
      <mesh position={[comprimento * 0.36, 26, 0]} castShadow>
        <boxGeometry args={[14, 34, boca * 0.9]} />
        <meshStandardMaterial color="#e9ecef" />
      </mesh>
      <Html position={[0, 34, 0]} center zIndexRange={[10, 0]}>
        <span className="rotulo-terminal">{nome}</span>
      </Html>
    </group>
  );
}

function Porteiner({ x, z }) {
  return (
    <group position={[x, 0, z]}>
      {[-12, 12].map((dz) => (
        <mesh key={dz} position={[0, 25, dz]} castShadow>
          <boxGeometry args={[2, 50, 2]} />
          <meshStandardMaterial color="#d9480f" />
        </mesh>
      ))}
      {/* lança sobre o navio */}
      <mesh position={[0, 50, -40]} castShadow>
        <boxGeometry args={[3, 3, 120]} />
        <meshStandardMaterial color="#d9480f" />
      </mesh>
    </group>
  );
}

/** Move a câmera suavemente até o foco (área do chão) e ângulo pedidos; depois deixa o usuário arrastar livre. */
function Camera({ foco, angulo, pedidoZoom }) {
  const { camera, size, controls } = useThree();
  const alvo = useRef(null);

  useEffect(() => {
    const { cx, cz, w, d } = foco;
    const a = (angulo * Math.PI) / 180;
    // tamanho projetado de um retângulo w x d girado no ângulo a, visto na elevação isométrica
    const larguraTela = Math.abs(w * Math.cos(a)) + Math.abs(d * Math.sin(a));
    const fundoTela = (Math.abs(w * Math.sin(a)) + Math.abs(d * Math.cos(a))) * Math.sin(ELEVACAO) + 4 * ALTURA;
    const zoom = Math.min(size.width / (larguraTela * 1.08), size.height / (fundoTela * 1.15));
    const centro = new THREE.Vector3(cx, 0, cz);
    const deslocamento = new THREE.Vector3(
      Math.sin(a) * Math.cos(ELEVACAO),
      Math.sin(ELEVACAO),
      Math.cos(a) * Math.cos(ELEVACAO),
    ).multiplyScalar(DISTANCIA);
    alvo.current = { centro, posicao: centro.clone().add(deslocamento), zoom, ate: performance.now() + 700 };
  }, [foco, angulo, size.width, size.height]);

  useEffect(() => {
    if (!pedidoZoom.fator) return;
    alvo.current = {
      centro: controls?.target.clone() ?? new THREE.Vector3(),
      posicao: camera.position.clone(),
      zoom: THREE.MathUtils.clamp(camera.zoom * pedidoZoom.fator, 0.3, 80),
      ate: performance.now() + 300,
    };
  }, [pedidoZoom]); // eslint-disable-line react-hooks/exhaustive-deps

  useFrame(() => {
    const a = alvo.current;
    if (!a || !controls) return;
    const k = 0.18;
    controls.target.lerp(a.centro, k);
    camera.position.lerp(a.posicao, k);
    camera.zoom = THREE.MathUtils.lerp(camera.zoom, a.zoom, k);
    camera.updateProjectionMatrix();
    controls.update();
    if (performance.now() > a.ate) alvo.current = null; // terminou: o arraste do usuário manda
  });
  return null;
}

function Containers({ itens, blocos, modo, faixaEtd, destaqueId, sobreId, aoPassar, aoClicar }) {
  const ref = useRef();
  const geometria = useMemo(() => new THREE.BoxGeometry(1, 1, 1), []);
  const textura = useMemo(() => texturaChapa(), []);
  const capacidade = Math.max(64, 2 ** Math.ceil(Math.log2(itens.length + 1)));

  useLayoutEffect(() => {
    const malha = ref.current;
    if (!malha) return;
    const m = new THREE.Matrix4();
    const pos = new THREE.Vector3();
    const escala = new THREE.Vector3();
    const q = new THREE.Quaternion();
    itens.forEach((p, i) => {
      const b = blocos[p.bloco];
      const comprimento = COMPRIMENTO[p.container.tamanho] ?? COMPRIMENTO[20];
      pos.set(
        b.x + (p.pilha - 0.5) * PASSO_PILHA,
        (p.altura - 0.5) * ALTURA * 1.03,
        b.z + (p.fileira - 0.5) * PASSO_FILEIRA,
      );
      escala.set(comprimento, ALTURA, LARGURA);
      malha.setMatrixAt(i, m.compose(pos, q, escala));
      let cor = corDo(p.container, modo, faixaEtd);
      if (p.container.id === destaqueId) cor = COR.destaque;
      else if (p.container.id === sobreId) cor = COR.sobre;
      malha.setColorAt(i, cor);
    });
    malha.count = itens.length;
    malha.instanceMatrix.needsUpdate = true;
    if (malha.instanceColor) malha.instanceColor.needsUpdate = true;
    malha.computeBoundingSphere();
  }, [itens, blocos, modo, faixaEtd, destaqueId, sobreId]);

  return (
    <instancedMesh
      key={capacidade} // recria só quando passa da capacidade
      ref={ref}
      args={[geometria, undefined, capacidade]}
      castShadow
      receiveShadow
      onPointerMove={(e) => {
        e.stopPropagation();
        aoPassar(itens[e.instanceId] ?? null);
      }}
      onPointerOut={() => aoPassar(null)}
      onClick={(e) => {
        if (e.delta > 4) return; // foi arraste do mapa, não clique
        e.stopPropagation();
        const p = itens[e.instanceId];
        if (p) aoClicar(p);
      }}
    >
      <meshStandardMaterial map={textura} roughness={0.7} metalness={0.05} />
    </instancedMesh>
  );
}

function Chao({ blocos, blocoFoco, aoFocar }) {
  return (
    <>
      {Object.values(blocos).map((b) => (
        <group key={b.nome}>
          <mesh rotation-x={-Math.PI / 2} position={[b.x + b.largura / 2, 0.01, b.z + b.profundidade / 2]} receiveShadow>
            <planeGeometry args={[b.largura + 3, b.profundidade + 3]} />
            <meshStandardMaterial color={b.nome === blocoFoco ? '#5c6470' : '#4a5059'} />
          </mesh>
          {/* faixas amarelas entre as pilhas */}
          {Array.from({ length: b.pilhas + 1 }, (_, i) => (
            <mesh key={i} rotation-x={-Math.PI / 2} position={[b.x + i * PASSO_PILHA, 0.03, b.z + b.profundidade / 2]}>
              <planeGeometry args={[0.25, b.profundidade + 1]} />
              <meshBasicMaterial color="#d4a72c" />
            </mesh>
          ))}
          <Html position={[b.x + b.largura / 2, 0.1, b.z - 2.5]} center zIndexRange={[10, 0]}>
            <button type="button" className="rotulo-bloco" onClick={() => aoFocar(b.nome)}>
              Bloco {b.nome} · {Math.round((100 * b.ocupadas) / b.total)}%
            </button>
          </Html>
        </group>
      ))}
    </>
  );
}

function Legenda({ modo, faixaEtd }) {
  if (modo === 'etd') {
    const [menor, maior] = faixaEtd;
    return (
      <Stack gap={2}>
        <Box
          h={10}
          w={200}
          style={{ background: 'linear-gradient(90deg, hsl(0 70% 50%), hsl(60 70% 50%), hsl(120 70% 50%))', borderRadius: 3 }}
        />
        <Text size="xs" c="dimmed">
          vermelho sai antes{menor ? ` (${fmtDataHora(new Date(menor).toISOString())})` : ''} · verde por último
          {maior ? ` (${fmtDataHora(new Date(maior).toISOString())})` : ''} · cinza = navio já partiu
        </Text>
      </Stack>
    );
  }
  if (modo === 'alertas') {
    const itens = [
      ['#e03131', 'bloqueado'],
      ['#f76707', 'conflito de empilhamento'],
      ['#fab005', 'carga perigosa'],
      ['#8fa3bf', 'normal'],
    ];
    return (
      <Group gap="sm">
        {itens.map(([cor, rotulo]) => (
          <Group gap={4} key={rotulo}>
            <Box w={12} h={12} bg={cor} style={{ borderRadius: 2 }} />
            <Text size="xs">{rotulo}</Text>
          </Group>
        ))}
      </Group>
    );
  }
  return (
    <Text size="xs" c="dimmed">
      Uma cor por {modo === 'navio' ? 'navio: containers do mesmo navio deveriam ficar juntos' : 'cliente'}
    </Text>
  );
}

function FichaContainer({ p }) {
  if (!p) {
    return (
      <Text size="xs" c="dimmed">
        Passe o mouse sobre um container para ver os dados; clique para abrir a pilha.
      </Text>
    );
  }
  const c = p.container;
  return (
    <Group gap="xs" wrap="wrap">
      <Text fw={700} ff="monospace" size="sm">
        {c.codigo}
      </Text>
      <Badge variant="light" size="sm">
        {c.tamanho}' {c.tipo}
      </Badge>
      <Text size="xs">{p.endereco}</Text>
      <Text size="xs" c="dimmed">
        {c.navio} · sai {fmtDataHora(c.etd)} · {c.cliente}
      </Text>
      {c.bloqueado && (
        <Badge color="red" size="sm">
          bloqueado
        </Badge>
      )}
      {c.conflito && (
        <Badge color="orange" size="sm">
          em cima de quem sai antes
        </Badge>
      )}
      {c.perigoso && (
        <Badge color="yellow" size="sm">
          perigoso
        </Badge>
      )}
    </Group>
  );
}

export function Patio3D({
  posicoes,
  altura = 560,
  destaqueId = null,
  aoClicarPilha,
  modoInicial = 'etd',
  cenario = 'crescente',
  navios = [],
}) {
  const [modo, setModo] = useState(modoInicial);
  const [layoutEscolhido, setLayout] = useState(null); // null = segue o cenário do pátio
  const layout = layoutEscolhido ?? (cenario === 'santos' ? 'santos' : 'compacto');
  const [sobre, setSobre] = useState(null);
  const [angulo, setAngulo] = useState(45);
  const [blocoFoco, setBlocoFoco] = useState(null); // null = pátio inteiro
  const [pedidoZoom, setPedidoZoom] = useState({});

  const { blocos, largura, profundidade, planejados = [], santos } = useMemo(
    () => layoutBlocos(posicoes, layout),
    [posicoes, layout],
  );
  const itens = useMemo(() => posicoes.filter((p) => p.container), [posicoes]);
  const faixaEtd = useMemo(() => {
    const futuros = itens.map((p) => new Date(p.container.etd).getTime()).filter((t) => t >= Date.now());
    return futuros.length ? [Math.min(...futuros), Math.max(...futuros)] : [0, 0];
  }, [itens]);

  // Só muda (e anima a câmera) quando o foco muda de verdade, não a cada atualização ao vivo
  const chaveFoco =
    blocoFoco && blocos[blocoFoco] ? `${layout}-${blocoFoco}` : `${layout}-tudo-${Math.round(largura)}-${Math.round(profundidade)}`;
  const foco = useMemo(() => {
    const b = blocoFoco && blocos[blocoFoco];
    if (b) return { cx: b.x + b.largura / 2, cz: b.z + b.profundidade / 2, w: b.largura + 6, d: b.profundidade + 10 };
    if (santos) {
      // pátio + cais + navios + gate
      const z0 = -SANTOS.retroCais - SANTOS.navio.boca - 10;
      const z1 = profundidade + 60;
      return { cx: largura / 2, cz: (z0 + z1) / 2, w: largura + 40, d: z1 - z0 };
    }
    return { cx: largura / 2, cz: profundidade / 2, w: largura + 10, d: profundidade + 10 };
  }, [chaveFoco]); // eslint-disable-line react-hooks/exhaustive-deps

  const nomesBlocos = Object.keys(blocos);
  const girar = (passo) => setAngulo((a) => a + passo);
  const zoom = (fator) => setPedidoZoom({ fator });
  const centro = [largura / 2, 0, profundidade / 2];
  const raio = Math.max(largura, profundidade) * (santos ? 1.2 : 1);

  return (
    <Paper withBorder radius="md" style={{ overflow: 'hidden' }}>
      <Group justify="space-between" p="xs" gap="xs" wrap="wrap">
        <Group gap="xs">
          <SegmentedControl size="xs" value={modo} onChange={setModo} data={MODOS_COR} aria-label="Colorir containers por" />
          <SegmentedControl
            size="xs"
            value={layout}
            onChange={(v) => {
              setLayout(v);
              setBlocoFoco(null);
            }}
            data={LAYOUTS}
            aria-label="Escala do pátio"
          />
        </Group>
        <Legenda modo={modo} faixaEtd={faixaEtd} />
      </Group>
      <Group px="xs" pb="xs" gap={6} wrap="wrap">
        <Button size="compact-xs" variant={blocoFoco ? 'default' : 'filled'} onClick={() => setBlocoFoco(null)}>
          Pátio inteiro
        </Button>
        {nomesBlocos.map((nome) => (
          <Button
            key={nome}
            size="compact-xs"
            variant={blocoFoco === nome ? 'filled' : 'default'}
            onClick={() => setBlocoFoco(nome)}
          >
            Bloco {nome}
          </Button>
        ))}
      </Group>

      <Box h={altura} style={{ position: 'relative', cursor: sobre ? 'pointer' : 'grab' }} bg="#2b3038">
        <Canvas shadows dpr={[1, 2]} onPointerMissed={() => setSobre(null)}>
          <OrthographicCamera makeDefault position={[centro[0] + 300, 300, centro[2] + 300]} zoom={2} near={1} far={8000} />
          <color attach="background" args={['#2b3038']} />
          <hemisphereLight args={['#ffffff', '#3a3f47', 1.1]} />
          <directionalLight
            position={[centro[0] - raio * 0.4, raio * 0.7, centro[2] + raio * 0.5]}
            intensity={1.6}
            castShadow
            shadow-mapSize={[2048, 2048]}
            shadow-camera-left={-raio}
            shadow-camera-right={raio}
            shadow-camera-top={raio}
            shadow-camera-bottom={-raio}
            shadow-camera-far={raio * 4}
            shadow-bias={-0.0005}
          >
            <object3D attach="target" position={centro} />
          </directionalLight>
          <mesh rotation-x={-Math.PI / 2} position={[centro[0], -0.02, centro[2]]} receiveShadow>
            <planeGeometry args={[largura + 60, profundidade + 60]} />
            <meshStandardMaterial color="#363b43" />
          </mesh>
          {santos && (
            <TerminalSantos largura={largura} profundidade={profundidade} navios={navios} planejados={planejados} />
          )}
          <Chao blocos={blocos} blocoFoco={blocoFoco} aoFocar={setBlocoFoco} />
          <Containers
            itens={itens}
            blocos={blocos}
            modo={modo}
            faixaEtd={faixaEtd}
            destaqueId={destaqueId}
            sobreId={sobre?.container.id}
            aoPassar={setSobre}
            aoClicar={(p) => aoClicarPilha?.({ bloco: p.bloco, fileira: p.fileira, pilha: p.pilha })}
          />
          {/* Mapa: arrastar move, roda dá zoom; sem girar livre */}
          <MapControls
            makeDefault
            enableRotate={false}
            enableDamping={false}
            screenSpacePanning
            minZoom={0.1}
            maxZoom={80}
            zoomToCursor
          />
          <Camera foco={foco} angulo={angulo} pedidoZoom={pedidoZoom} />
        </Canvas>

        <Stack gap={6} style={{ position: 'absolute', right: 12, top: 12 }}>
          <Tooltip label="Aproximar" position="left">
            <ActionIcon size="lg" variant="default" onClick={() => zoom(1.4)} aria-label="Aproximar">
              <IconZoomIn size={18} />
            </ActionIcon>
          </Tooltip>
          <Tooltip label="Afastar" position="left">
            <ActionIcon size="lg" variant="default" onClick={() => zoom(1 / 1.4)} aria-label="Afastar">
              <IconZoomOut size={18} />
            </ActionIcon>
          </Tooltip>
          <Tooltip label="Girar 90° à esquerda" position="left">
            <ActionIcon size="lg" variant="default" onClick={() => girar(-90)} aria-label="Girar à esquerda">
              <IconRotate2 size={18} />
            </ActionIcon>
          </Tooltip>
          <Tooltip label="Girar 90° à direita" position="left">
            <ActionIcon size="lg" variant="default" onClick={() => girar(90)} aria-label="Girar à direita">
              <IconRotateClockwise2 size={18} />
            </ActionIcon>
          </Tooltip>
          <Tooltip label="Enquadrar de novo" position="left">
            <ActionIcon
              size="lg"
              variant="default"
              onClick={() => setAngulo((a) => a + 360)} // mesmo ângulo visual, força reenquadrar
              aria-label="Enquadrar"
            >
              <IconFocusCentered size={18} />
            </ActionIcon>
          </Tooltip>
        </Stack>
      </Box>

      <Box p="xs" mih={44}>
        <FichaContainer p={sobre} />
      </Box>
      <Text size="xs" c="dimmed" px="xs" pb="xs">
        Arraste para mover o mapa · roda do mouse para zoom · botões à direita para girar · clique no nome de um bloco
        para aproximar · {itens.length.toLocaleString('pt-BR')} containers em {nomesBlocos.length} blocos
        {santos &&
          ` · escala real: cais de ${SANTOS.cais.toLocaleString('pt-BR')} m, blocos de ${Math.round(
            SANTOS.bloco.pilhas * PASSO_PILHA,
          )} m${planejados.length ? ` · ${planejados.length} blocos em contorno: o que falta para o porte de um terminal de Santos` : ''}`}
      </Text>
    </Paper>
  );
}

export default Patio3D;
