/**
 * Pátio em 3D com navegação de mapa: vista isométrica fixa (sem girar livre).
 * - Arrastar move o mapa, roda/botões dão zoom.
 * - Girar só em passos de 90° pelos botões.
 * - Clicar no nome de um bloco (ou nos chips) aproxima nele; "Ver tudo" volta.
 * Cada container é uma caixa na posição real (bloco, fileira, pilha, altura), num único
 * InstancedMesh: aguenta milhares de containers. Clique num container abre a pilha.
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
const DISTANCIA = 600; // câmera ortográfica: a distância só afeta o recorte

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

/** Onde fica cada bloco no chão (grade de blocos, como um terminal real). */
function layoutBlocos(posicoes) {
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

export function Patio3D({ posicoes, altura = 560, destaqueId = null, aoClicarPilha, modoInicial = 'etd' }) {
  const [modo, setModo] = useState(modoInicial);
  const [sobre, setSobre] = useState(null);
  const [angulo, setAngulo] = useState(45);
  const [blocoFoco, setBlocoFoco] = useState(null); // null = pátio inteiro
  const [pedidoZoom, setPedidoZoom] = useState({});

  const { blocos, largura, profundidade } = useMemo(() => layoutBlocos(posicoes), [posicoes]);
  const itens = useMemo(() => posicoes.filter((p) => p.container), [posicoes]);
  const faixaEtd = useMemo(() => {
    const futuros = itens.map((p) => new Date(p.container.etd).getTime()).filter((t) => t >= Date.now());
    return futuros.length ? [Math.min(...futuros), Math.max(...futuros)] : [0, 0];
  }, [itens]);

  // Só muda (e anima a câmera) quando o foco muda de verdade, não a cada atualização ao vivo
  const chaveFoco = blocoFoco && blocos[blocoFoco] ? blocoFoco : `tudo-${Math.round(largura)}-${Math.round(profundidade)}`;
  const foco = useMemo(() => {
    const b = blocoFoco && blocos[blocoFoco];
    if (b) return { cx: b.x + b.largura / 2, cz: b.z + b.profundidade / 2, w: b.largura + 6, d: b.profundidade + 10 };
    return { cx: largura / 2, cz: profundidade / 2, w: largura + 10, d: profundidade + 10 };
  }, [chaveFoco]); // eslint-disable-line react-hooks/exhaustive-deps

  const nomesBlocos = Object.keys(blocos);
  const girar = (passo) => setAngulo((a) => a + passo);
  const zoom = (fator) => setPedidoZoom({ fator });
  const centro = [largura / 2, 0, profundidade / 2];

  return (
    <Paper withBorder radius="md" style={{ overflow: 'hidden' }}>
      <Group justify="space-between" p="xs" gap="xs" wrap="wrap">
        <SegmentedControl size="xs" value={modo} onChange={setModo} data={MODOS_COR} aria-label="Colorir containers por" />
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
          <OrthographicCamera makeDefault position={[centro[0] + 300, 300, centro[2] + 300]} zoom={2} near={1} far={3000} />
          <color attach="background" args={['#2b3038']} />
          <hemisphereLight args={['#ffffff', '#3a3f47', 1.1]} />
          <directionalLight
            position={[centro[0] - 120, 220, centro[2] + 160]}
            intensity={1.6}
            castShadow
            shadow-mapSize={[2048, 2048]}
            shadow-camera-left={-Math.max(largura, profundidade)}
            shadow-camera-right={Math.max(largura, profundidade)}
            shadow-camera-top={Math.max(largura, profundidade)}
            shadow-camera-bottom={-Math.max(largura, profundidade)}
            shadow-camera-far={1000}
            shadow-bias={-0.0005}
          >
            <object3D attach="target" position={centro} />
          </directionalLight>
          <mesh rotation-x={-Math.PI / 2} position={[centro[0], -0.02, centro[2]]} receiveShadow>
            <planeGeometry args={[largura + 60, profundidade + 60]} />
            <meshStandardMaterial color="#363b43" />
          </mesh>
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
            minZoom={0.3}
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
      </Text>
    </Paper>
  );
}

export default Patio3D;
