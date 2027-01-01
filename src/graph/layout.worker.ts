/// <reference lib="webworker" />

import {
  forceCollide,
  forceLink,
  forceManyBody,
  forceSimulation,
  forceX,
  forceY,
} from 'd3-force';
import type { SimulationLinkDatum, SimulationNodeDatum } from 'd3-force';
import type { LayoutRequest, LayoutResponse } from './layoutProtocol';

type LayoutNode = SimulationNodeDatum & {
  index: number;
};

type LayoutLink = SimulationLinkDatum<LayoutNode>;

const worker = self as unknown as DedicatedWorkerGlobalScope;

worker.onmessage = (event: MessageEvent<LayoutRequest>) => {
  const { nodeCount, edgeCount, edgeSources, edgeTargets } = event.data;

  if (nodeCount === 0) {
    const positions = new Float32Array(0);
    worker.postMessage(
      { type: 'done', positions } satisfies LayoutResponse,
      [positions.buffer as ArrayBuffer],
    );
    return;
  }

  const nodes: LayoutNode[] = new Array(nodeCount);
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));

  for (let i = 0; i < nodeCount; i++) {
    // Детерминированная спираль: раскладка не зависит от случайных чисел.
    const radius = 12 * Math.sqrt(i + 1);
    const angle = i * goldenAngle;
    nodes[i] = {
      index: i,
      x: Math.cos(angle) * radius,
      y: Math.sin(angle) * radius,
    };
  }

  const links: LayoutLink[] = new Array(edgeCount);
  for (let edge = 0; edge < edgeCount; edge++) {
    links[edge] = {
      source: edgeSources[edge],
      target: edgeTargets[edge],
    };
  }

  const denseGraph = nodeCount > 1500;

  const simulation = forceSimulation<LayoutNode>(nodes)
    .force(
      'link',
      forceLink<LayoutNode, LayoutLink>(links)
        .id((_, index) => index)
        .distance(denseGraph ? 32 : 54)
        .strength(denseGraph ? 0.1 : 0.14),
    )
    .force(
      'charge',
      forceManyBody<LayoutNode>()
        .strength(denseGraph ? -20 : -42)
        .theta(0.9)
        .distanceMax(1400),
    )
    .force('collide', forceCollide<LayoutNode>(denseGraph ? 3 : 5).iterations(1))
    .force('x', forceX<LayoutNode>(0).strength(0.04))
    .force('y', forceY<LayoutNode>(0).strength(0.04))
    .stop();

  const totalTicks = denseGraph ? 180 : 260;
  const progressStep = Math.max(1, Math.floor(totalTicks / 10));

  for (let tick = 1; tick <= totalTicks; tick++) {
    simulation.tick();

    if (tick % progressStep === 0 || tick === totalTicks) {
      worker.postMessage({
        type: 'progress',
        progress: tick / totalTicks,
      } satisfies LayoutResponse);
    }
  }

  simulation.stop();

  const positions = new Float32Array(nodeCount * 2);

  for (let i = 0; i < nodeCount; i++) {
    const node = nodes[i];
    const x = Number.isFinite(node.x) ? node.x! : 0;
    const y = Number.isFinite(node.y) ? node.y! : 0;
    positions[i * 2] = x;
    positions[i * 2 + 1] = y;
  }

  worker.postMessage(
    { type: 'done', positions } satisfies LayoutResponse,
    [positions.buffer as ArrayBuffer],
  );
};
