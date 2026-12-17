import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const chatPage = readFileSync(new URL('../src/pages/ChatPage.jsx', import.meta.url), 'utf8');
const styles = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');

test('ChatPage wires the E2EE group call session and media transport into the UI', () => {
  assert.match(chatPage, /import \{ createGroupCallSession \} from "\.\.\/services\/groupCallSession"/);
  assert.match(chatPage, /import \{ createGroupCallMedia, isGroupMediaSupported \} from "\.\.\/services\/groupCallMedia"/);
  assert.match(chatPage, /socket\.on\("call:group", \(msg\) => \{/);
  assert.match(chatPage, /msg\.kind !== "group_join"/);
  assert.match(chatPage, /const joinGroupCall = async \(existingCallId\) => \{/);
  assert.match(chatPage, /const session = createGroupCallSession\(\{/);
  assert.match(chatPage, /media = createGroupCallMedia\(\{/);
  assert.match(chatPage, /onFrame: \(frame\) => \{/);
  assert.match(chatPage, /media\.handleFrame\(frame\)/);
  assert.match(chatPage, /onSas: \(code, epoch\) => \{/);
  assert.match(chatPage, /media\.notifyEpoch\(epoch\)/);
  assert.match(chatPage, /onParticipants: \(list\) => \{/);
  assert.match(chatPage, /media\.notifyParticipants\(\)/);
  assert.match(chatPage, /const stopGroupCall = \(\) => \{/);
  assert.match(chatPage, /active\.media\.stop\(\)/);
  assert.match(chatPage, /active\.session\.leave\(\)/);
  assert.match(chatPage, /const toggleGroupCallMute = \(\) => \{/);
  assert.match(chatPage, /active\.media\.setMuted\(next\)/);

  // Кнопка запуска, баннер входящего звонка и панель активного звонка.
  assert.match(chatPage, />\s*Групповой звонок\s*<\/button>/);
  assert.match(chatPage, /onClick=\{\(\) => joinGroupCall\(null\)\}/);
  assert.match(chatPage, /aria-label="Входящий групповой звонок"/);
  assert.match(chatPage, /onClick=\{\(\) => joinGroupCall\(incomingGroupCall\.callId\)\}/);
  assert.match(chatPage, /aria-label="Групповой звонок"/);
  assert.match(chatPage, /Код сверки группы/);
  assert.match(chatPage, /onClick=\{toggleGroupCallMute\}/);
  assert.match(chatPage, /onClick=\{stopGroupCall\}/);
  assert.match(chatPage, /isGroupChat && !groupCall && !call && !incomingCall && !incomingGroupCall/);

  // При размонтировании чата групповой звонок корректно завершается.
  assert.match(chatPage, /if \(groupCallRef\.current\) \{\s*const activeGroupCall = groupCallRef\.current;[\s\S]*?activeGroupCall\.media\.stop\(\);[\s\S]*?activeGroupCall\.session\.leave\(\);/);

  assert.match(styles, /\.call-participant-list \{/);
});
