// Единственная точка доступа к нативному модулю. Тесты и web-сборка не
// импортируют этот файл (логика в crypto.js принимает native параметром).
import { requireNativeModule } from 'expo-modules-core';

export const native = requireNativeModule('MedcoreCrypto');
export default native;
