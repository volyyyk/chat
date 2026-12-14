/**
 * Знак Loomed для мобильного: тонкая нить выходит из одной точки,
 * раскрывается в пучок и собирается в узел.
 *
 * Вектор рисуется react-native-svg (уже в зависимостях, ничего не скачиваем).
 * Анимация — только strokeDashoffset, при Reduce Motion сразу конечный кадр.
 * Наклона устройства здесь нет: сенсоры не обязательны (DESIGN.md §8).
 */
import React, { useEffect, useRef, useState } from 'react';
import { Animated, AccessibilityInfo, Easing } from 'react-native';
import Svg, { Path, Circle, G } from 'react-native-svg';
import { colors } from '../styles/colors';

const AnimatedPath = Animated.createAnimatedComponent(Path);

const VIEW_W = 64;
const VIEW_H = 96;
const THREAD_MS = 1100;

const spreadFor = (index, count) => (count <= 1 ? 0 : (index / (count - 1)) * 2 - 1);

const strandPath = (spread) => {
  const outX = 32 + spread * 27;
  const endX = 32 + spread * 17;
  return `M32 88 C${outX} 70, ${outX} 46, ${32 + spread * 7} 34 S${endX} 24, ${endX} 8`;
};

const ThreadMark = ({ size = 32, strands = 5, animated = false, label = 'Loomed', color }) => {
  const [reduceMotion, setReduceMotion] = useState(false);
  const progress = useRef(new Animated.Value(animated ? 0 : 1)).current;

  useEffect(() => {
    let active = true;
    AccessibilityInfo.isReduceMotionEnabled()
      .then((value) => {
        if (active) setReduceMotion(Boolean(value));
      })
      .catch(() => {});
    const subscription = AccessibilityInfo.addEventListener &&
      AccessibilityInfo.addEventListener('reduceMotionChanged', (value) => {
        if (active) setReduceMotion(Boolean(value));
      });
    return () => {
      active = false;
      if (subscription && subscription.remove) subscription.remove();
    };
  }, []);

  useEffect(() => {
    if (!animated || reduceMotion) {
      progress.setValue(1);
      return;
    }
    progress.setValue(0);
    Animated.timing(progress, {
      toValue: 1,
      duration: THREAD_MS,
      easing: Easing.bezier(0.2, 0.7, 0.3, 1),
      useNativeDriver: false,
    }).start();
  }, [animated, reduceMotion, progress]);

  const stroke = color || colors.primary[600];
  const dashOffset = progress.interpolate({ inputRange: [0, 1], outputRange: [100, 0] });
  const paths = Array.from({ length: strands }, (_, index) => strandPath(spreadFor(index, strands)));

  return (
    <Svg
      width={Math.round((size * VIEW_W) / VIEW_H)}
      height={size}
      viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
      accessible
      accessibilityRole="image"
      accessibilityLabel={label}
    >
      <G>
        <Circle cx={32} cy={28} r={8} fill={stroke} opacity={0.14} />
        {paths.map((d, index) => (
          <AnimatedPath
            key={d + index}
            d={d}
            fill="none"
            stroke={stroke}
            strokeWidth={1.25}
            strokeLinecap="round"
            strokeDasharray={[100, 100]}
            strokeDashoffset={dashOffset}
          />
        ))}
        <AnimatedPath
          d="M32 88 L32 96"
          fill="none"
          stroke={stroke}
          strokeWidth={1.25}
          strokeLinecap="round"
          strokeDasharray={[100, 100]}
          strokeDashoffset={dashOffset}
        />
        <AnimatedPath
          d="M32 2 L32 10"
          fill="none"
          stroke={stroke}
          strokeWidth={1.25}
          strokeLinecap="round"
          strokeDasharray={[100, 100]}
          strokeDashoffset={dashOffset}
        />
        <Circle cx={32} cy={28} r={1.8} fill={stroke} />
      </G>
    </Svg>
  );
};

export default ThreadMark;
