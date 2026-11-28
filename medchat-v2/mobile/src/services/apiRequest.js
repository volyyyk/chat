/**
 * Minimal authorized JSON request helper for simple screens.
 * Throws Error(message) on non-2xx so screens can show it.
 */

import { API_BASE_URL } from '../config/config';

export const apiRequest = async (token, method, path, body) => {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;

  const response = await fetch(API_BASE_URL + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  let data = null;
  try {
    data = await response.json();
  } catch (e) {
    data = null;
  }

  if (!response.ok) {
    throw new Error((data && data.message) || 'Ошибка сервера (' + response.status + ')');
  }
  return data;
};

export default apiRequest;
