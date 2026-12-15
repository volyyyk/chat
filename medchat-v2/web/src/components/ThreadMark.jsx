/**
 * Знак Loomed: тонкая нить выходит из одной точки, раскрывается в пучок
 * и собирается в узел. SVG с pathLength=100 — рисуется через stroke-dashoffset,
 * без Canvas, WebGL и тяжёлых фильтров.
 *
 * Правила (DESIGN.md §8): одна нить на экран, анимация 900–1600 мс один раз,
 * при prefers-reduced-motion — сразу конечное состояние, наклон устройства
 * двигает пучок не больше 2 px и не требует разрешений.
 */
import React, { useEffect, useRef, useState } from 'react';

const VIEW_W = 64;
const VIEW_H = 96;
const KNOT = { x: 32, y: 28 };
const ORIGIN = { x: 32, y: 88 };

const spreadFor = (index, count) => (count <= 1 ? 0 : (index / (count - 1)) * 2 - 1);

const strandPath = (spread) => {
  const endX = 32 + spread * 17;
  const endY = 8;
  const outX = 32 + spread * 27;
  return (
    'M' + ORIGIN.x + ' ' + ORIGIN.y +
    ' C' + outX + ' 70, ' + outX + ' 46, ' + (32 + spread * 7) + ' 34' +
    ' S' + endX + ' 24, ' + endX + ' ' + endY
  );
};

export default function ThreadMark({
  size = 32,
  strands = 5,
  animated = false,
  tilt = false,
  label = 'Loomed',
  state = 'idle',
  className = '',
}) {
  const groupRef = useRef(null);
  const [staticFrame, setStaticFrame] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return undefined;
    const query = window.matchMedia('(prefers-reduced-motion: reduce)');
    const sync = () => setStaticFrame(query.matches);
    sync();
    if (query.addEventListener) {
      query.addEventListener('change', sync);
      return () => query.removeEventListener('change', sync);
    }
    return undefined;
  }, []);

  useEffect(() => {
    if (!tilt || staticFrame) return undefined;
    if (typeof window === 'undefined' || !window.DeviceOrientationEvent) return undefined;
    const onOrientation = (event) => {
      if (event.beta == null || event.gamma == null) return;
      const x = Math.max(-2, Math.min(2, (event.gamma / 45) * 2));
      const y = Math.max(-2, Math.min(2, ((event.beta - 45) / 45) * 2));
      const node = groupRef.current;
      if (!node) return;
      node.style.setProperty('--thread-tilt-x', x.toFixed(2) + 'px');
      node.style.setProperty('--thread-tilt-y', y.toFixed(2) + 'px');
    };
    window.addEventListener('deviceorientation', onOrientation);
    return () => window.removeEventListener('deviceorientation', onOrientation);
  }, [tilt, staticFrame]);

  const paths = Array.from({ length: strands }, (_, index) => strandPath(spreadFor(index, strands)));
  // Состояния соединения читаются не только цветом: класс задаёт форму/пульс,
  // а aria-label называет состояние словами для скринридера.
  const stateLabels = {
    idle: '',
    connecting: 'Устанавливаем защищённое соединение',
    lost: 'Соединение потеряно, сообщения ждут отправки',
    ok: 'Соединение восстановлено',
  };
  const stateClass = state === 'idle' ? '' : ' thread-mark--' + state;
  const fullLabel = (stateLabels[state] ? stateLabels[state] + '. ' : '') + label;
  const classes = ['thread-mark'];
  if (animated && !staticFrame) classes.push('thread-mark--draw');
  if (staticFrame) classes.push('is-static');
  if (className) classes.push(className);

  return (
    <svg
      className={classes.join(' ') + stateClass}
      width={Math.round((size * VIEW_W) / VIEW_H)}
      height={size}
      viewBox={'0 0 ' + VIEW_W + ' ' + VIEW_H}
      role="img"
      aria-label={fullLabel || undefined}
      aria-hidden={label ? undefined : 'true'}
      focusable="false"
    >
      <g ref={groupRef} data-tilt={tilt ? '' : undefined}>
        <circle className="thread-halo" cx={KNOT.x} cy={KNOT.y} r="8" />
        {paths.map((d, index) => (
          <path
            key={d + index}
            className="thread-strand"
            d={d}
            pathLength="100"
            style={index === 0 ? undefined : { animationDelay: (index * 60) + 'ms' }}
          />
        ))}
        <line className="thread-strand" x1={ORIGIN.x} y1={ORIGIN.y} x2={ORIGIN.x} y2={VIEW_H} pathLength="100" />
        <line className="thread-strand" x1={32} y1="2" x2="32" y2="10" pathLength="100" />
        <circle className="thread-node" cx={KNOT.x} cy={KNOT.y} r="1.8" />
      </g>
    </svg>
  );
}
