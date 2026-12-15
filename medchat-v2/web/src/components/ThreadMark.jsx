/**
 * Знак Loomed: тонкая нить выходит из одной точки, раскрывается в клубок
 * переплетённых волокон и собирается в узел. SVG с pathLength=100 — рисуется
 * через stroke-dashoffset, без Canvas, WebGL и тяжёлых фильтров.
 *
 * Правила (DESIGN.md §8): одна нить на экран, анимация 900–1600 мс один раз,
 * при prefers-reduced-motion — сразу конечное состояние, наклон устройства
 * двигает пучок не больше 2 px и не требует разрешений.
 */
import React, { useEffect, useRef, useState } from 'react';

const VIEW_W = 64;
const VIEW_H = 96;
const KNOT = { x: 32, y: 44 };
const TOP = { x: 32, y: 24 };
const BOTTOM = { x: 32, y: 64 };
const ORIGIN = { x: 32, y: 92 };

const spreadFor = (index, count) => (count <= 1 ? 0 : (index / (count - 1)) * 2 - 1);

// Шар из нитей: каждое волокно идёт от верхнего полюса к нижнему,
// выгибаясь в сторону. Пучок читается как клубок, а не как контур лампы.
const strandPath = (spread) => {
  const bow = 30 * spread;
  return (
    'M' + TOP.x + ' ' + TOP.y +
    ' C' + (TOP.x + bow) + ' ' + (TOP.y + 9) + ', ' + (BOTTOM.x + bow) + ' ' + (BOTTOM.y - 9) +
    ', ' + BOTTOM.x + ' ' + BOTTOM.y
  );
};

// Поперечные волокна: короткие дуги, которые переплетают пучок по горизонтали.
const weftPath = (spread) => {
  const y = KNOT.y + spread * 9;
  return (
    'M' + (KNOT.x - 13) + ' ' + (y - 5) +
    ' Q' + KNOT.x + ' ' + (y + 6) + ', ' + (KNOT.x + 13) + ' ' + (y - 5)
  );
};

export default function ThreadMark({
  size = 32,
  strands = 7,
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
  const wefts = Array.from({ length: Math.max(2, strands - 3) }, (_, index) => weftPath(spreadFor(index, Math.max(2, strands - 3))));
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
        <circle className="thread-halo" cx={KNOT.x} cy={KNOT.y} r="21" />
        {paths.map((d, index) => (
          <path
            key={d + index}
            className="thread-strand"
            d={d}
            pathLength="100"
            style={index === 0 ? undefined : { animationDelay: (index * 60) + 'ms' }}
          />
        ))}
        {wefts.map((d, index) => (
          <path
            key={d + 'w' + index}
            className="thread-strand thread-weft"
            d={d}
            pathLength="100"
            style={{ animationDelay: (index * 90 + 120) + 'ms' }}
          />
        ))}
        <line className="thread-strand thread-tail" x1={TOP.x} y1="2" x2={TOP.x} y2={TOP.y} pathLength="100" />
        <line className="thread-strand thread-tail" x1={ORIGIN.x} y1={BOTTOM.y} x2={ORIGIN.x} y2={VIEW_H} pathLength="100" />
        <circle className="thread-node" cx={KNOT.x} cy={KNOT.y} r="2" />
      </g>
    </svg>
  );
}
