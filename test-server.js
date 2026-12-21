const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const PORT = process.env.TEST_PORT || 3199;
const BASE = `http://127.0.0.1:${PORT}`;
const WS_BASE = `ws://127.0.0.1:${PORT}/ws`;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function api(method, route, { token, body, form } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload;
  if (form) {
    payload = form;
  } else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(BASE + route, { method, headers, body: payload });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, data, headers: res.headers, text };
}

function openWs(token, inbox) {
  const ws = new WebSocket(`${WS_BASE}?token=${encodeURIComponent(token)}`);
  ws.addEventListener('message', (ev) => {
    try {
      inbox.push(JSON.parse(ev.data));
    } catch {}
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WS connect timeout')), 4000);
    ws.addEventListener('open', () => {
      clearTimeout(timer);
      resolve(ws);
    });
    ws.addEventListener('close', (e) => {
      clearTimeout(timer);
      reject(new Error('WS closed early: ' + e.code));
    });
  });
}

async function waitFor(fn, timeout = 4000, label = 'condition') {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const v = fn();
    if (v) return v;
    await sleep(40);
  }
  throw new Error('Timeout waiting for: ' + label);
}

async function registerUser(username, password, displayName) {
  const r = await api('POST', '/api/auth/register', {
    body: { username, password, passwordConfirm: password, displayName },
  });
  assert.equal(r.status, 201, `${username}: ${JSON.stringify(r.data)}`);
  return { token: r.data.token, user: r.data.user };
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'messenger-test-'));
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: tmpDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  child.stdout.on('data', (d) => (serverLog += d.toString()));
  child.stderr.on('data', (d) => (serverLog += d.toString()));

  const sockets = [];
  let passed = 0;

  async function check(name, fn) {
    await fn();
    passed += 1;
    console.log('  ✓', name);
  }

  try {
    await waitFor(() => serverLog.includes('запущен'), 8000, 'server startup');

    const health = await api('GET', '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.data.ok, true);

    let teacherToken, ivanToken, mariaToken, petrToken, sashaToken;
    let teacher, ivan, maria, petr, sasha;
    let mathChat, physChat;

    console.log('\n1. Пустая стартовая база и регистрация реальных людей');
    await check('До регистрации нет ни людей, ни групп, ни объявлений (только после входа)', async () => {
      const { token, user } = await registerUser('teacher', 'teach123', 'Учитель Тестовый');
      teacherToken = token;
      teacher = user;

      const users = (await api('GET', '/api/users', { token })).data.users;
      assert.equal(users.length, 1, 'в системе ровно 1 зарегистрированный человек');
      assert.equal(users[0].username, 'teacher');
      assert.equal(users[0].passwordHash, undefined);

      const chats = (await api('GET', '/api/chats', { token })).data.chats;
      assert.deepEqual(chats, [], 'никаких готовых групп или контактов');

      const posts = (await api('GET', '/api/posts', { token })).data.posts;
      assert.deepEqual(posts, [], 'никаких готовых объявлений');
    });

    await check('Валидация логина и пароля при регистрации', async () => {
      for (const bad of [
        { username: 'ab', password: 'pass123', passwordConfirm: 'pass123', displayName: 'Тест' },
        { username: 'user_ok', password: '123456', passwordConfirm: '123456', displayName: 'Тест' },
        { username: 'user_ok', password: 'abcdef', passwordConfirm: 'abcdef', displayName: 'Тест' },
        { username: 'user_ok', password: 'a1b', passwordConfirm: 'a1b', displayName: 'Тест' },
        { username: 'user_ok', password: 'pass123', passwordConfirm: 'pass124', displayName: 'Тест' },
        { username: 'bad name!', password: 'pass123', passwordConfirm: 'pass123', displayName: 'Тест' },
      ]) {
        const r = await api('POST', '/api/auth/register', { body: bad });
        assert.equal(r.status, 400, JSON.stringify(bad) + ' должен отклоняться');
      }

      const dup = await api('POST', '/api/auth/register', {
        body: { username: 'TEACHER', password: 'pass123', passwordConfirm: 'pass123', displayName: 'Копия' },
      });
      assert.equal(dup.status, 409);
    });

    await check('Регистрация остальных людей и проверка входа по логину/паролю', async () => {
      ({ token: ivanToken, user: ivan } = await registerUser('ivan', 'ivan123', 'Иван Иванов'));
      ({ token: mariaToken, user: maria } = await registerUser('maria', 'maria123', 'Мария Петрова'));
      ({ token: petrToken, user: petr } = await registerUser('petr', 'petr123', 'Пётр Сидоров'));
      ({ token: sashaToken, user: sasha } = await registerUser('sasha', 'sasha123', 'Саша Смирнов'));

      const users = (await api('GET', '/api/users', { token: teacherToken })).data.users;
      assert.equal(users.length, 5, 'отображаются только 5 реально зарегистрированных людей');

      const wrongPass = await api('POST', '/api/auth/login', { body: { username: 'ivan', password: 'wrong123' } });
      assert.equal(wrongPass.status, 401);
      const wrongUser = await api('POST', '/api/auth/login', { body: { username: 'ghost', password: 'ivan123' } });
      assert.equal(wrongUser.status, 401);
      const okLogin = await api('POST', '/api/auth/login', { body: { username: 'Ivan', password: 'ivan123' } });
      assert.equal(okLogin.status, 200);
      assert.ok(okLogin.data.token);

      const noAuth = await api('GET', '/api/chats');
      assert.equal(noAuth.status, 401);
    });

    console.log('\n2. Группы: создаются вручную, видны только участникам');
    await check('Созданные группы появляются только у участников; новый человек не видит чужих групп', async () => {
      mathChat = (
        await api('POST', '/api/chats/group', {
          token: teacherToken,
          body: { title: 'Математика', memberIds: [ivan.id, maria.id] },
        })
      ).data.chat;
      physChat = (
        await api('POST', '/api/chats/group', {
          token: teacherToken,
          body: { title: 'Физика', memberIds: [petr.id] },
        })
      ).data.chat;
      assert.ok(mathChat && mathChat.type === 'group');
      assert.ok(physChat && physChat.type === 'group');

      const ic = (await api('GET', '/api/chats', { token: ivanToken })).data.chats;
      assert.deepEqual(ic.map((c) => c.id), [mathChat.id]);

      const pc = (await api('GET', '/api/chats', { token: petrToken })).data.chats;
      assert.deepEqual(pc.map((c) => c.id), [physChat.id]);
    });
    await check('Неучастник получает 403 на просмотр, историю, отправку и добавление в чужую группу', async () => {
      for (const [method, url, body] of [
        ['GET', `/api/chats/${mathChat.id}`],
        ['GET', `/api/chats/${mathChat.id}/messages`],
        ['POST', `/api/chats/${mathChat.id}/messages`, { text: 'вторжение' }],
        ['POST', `/api/chats/${mathChat.id}/members`, { memberIds: [petr.id] }],
      ]) {
        const r = await api(method, url, { token: petrToken, body });
        assert.equal(r.status, 403, `${method} ${url} -> ${r.status}`);
      }
    });
    await check('Участник добавляет нового участника; выход и удаление админом работают', async () => {
      const add = await api('POST', `/api/chats/${mathChat.id}/members`, {
        token: ivanToken,
        body: { memberIds: [sasha.id] },
      });
      assert.equal(add.status, 200);
      const sc = (await api('GET', '/api/chats', { token: sashaToken })).data.chats;
      assert.ok(sc.some((c) => c.id === mathChat.id));

      const outsiderAdd = await api('POST', `/api/chats/${mathChat.id}/members`, {
        token: petrToken,
        body: { memberIds: [petr.id] },
      });
      assert.equal(outsiderAdd.status, 403);

      const removeByUser = await api('DELETE', `/api/chats/${mathChat.id}/members/${ivan.id}`, { token: sashaToken });
      assert.equal(removeByUser.status, 403);

      const leave = await api('DELETE', `/api/chats/${mathChat.id}/members/${sasha.id}`, { token: sashaToken });
      assert.equal(leave.status, 200);
      assert.equal((await api('GET', '/api/chats', { token: sashaToken })).data.chats.length, 0);

      const adminRemove = await api('DELETE', `/api/chats/${mathChat.id}/members/${maria.id}`, { token: teacherToken });
      assert.equal(adminRemove.status, 200);
      assert.ok(!(await api('GET', '/api/chats', { token: mariaToken })).data.chats.some((c) => c.id === mathChat.id));

      // Вернём Марию обратно для следующих проверок
      await api('POST', `/api/chats/${mathChat.id}/members`, { token: teacherToken, body: { memberIds: [maria.id] } });
    });

    console.log('\n3. Личные сообщения');
    await check('Личный чат создаётся между двумя реальными людьми, третьим недоступен', async () => {
      const dm = await api('POST', '/api/chats/dm', { token: petrToken, body: { userId: maria.id } });
      assert.equal(dm.status, 200);
      const dmId = dm.data.chat.id;

      const dm2 = await api('POST', '/api/chats/dm', { token: mariaToken, body: { userId: petr.id } });
      assert.equal(dm2.data.chat.id, dmId);

      const sent = await api('POST', `/api/chats/${dmId}/messages`, { token: petrToken, body: { text: 'Привет лично' } });
      assert.equal(sent.status, 201);

      const mariaMsgs = await api('GET', `/api/chats/${dmId}/messages`, { token: mariaToken });
      assert.equal(mariaMsgs.data.messages.length, 1);
      const ivanRead = await api('GET', `/api/chats/${dmId}/messages`, { token: ivanToken });
      assert.equal(ivanRead.status, 403);
    });

    console.log('\n4. Объявления: создание, список, закрепление, адресность группе');
    let groupAnnId;
    await check('Список объявлений содержит только реально созданные посты и учитывает группы', async () => {
      const gAnn = await api('POST', '/api/posts', {
        token: teacherToken,
        body: { type: 'announcement', title: 'Объявление только для математики', text: 'Текст', groupId: mathChat.id, pinned: true },
      });
      assert.equal(gAnn.status, 201);
      groupAnnId = gAnn.data.post.id;

      const allAnn = await api('POST', '/api/posts', {
        token: teacherToken,
        body: { type: 'announcement', title: 'Общее объявление', text: 'Для всех' },
      });
      assert.equal(allAnn.status, 201);

      const petrPosts = (await api('GET', '/api/posts', { token: petrToken })).data.posts;
      assert.equal(petrPosts.length, 1, 'Пётр видит только общее объявление');
      assert.equal(petrPosts[0].title, 'Общее объявление');
      assert.equal((await api('GET', `/api/posts/${groupAnnId}`, { token: petrToken })).status, 403);

      const wrongGroupPost = await api('POST', '/api/posts', {
        token: petrToken,
        body: { type: 'announcement', title: 'Чужая группа', text: 'x', groupId: mathChat.id },
      });
      assert.equal(wrongGroupPost.status, 403);
    });
    await check('Закрепление: автор закрепляет/открепляет, чужой обычный пользователь не может', async () => {
      const pinByOther = await api('POST', `/api/posts/${groupAnnId}/pin`, { token: petrToken, body: { pinned: false } });
      assert.equal(pinByOther.status, 403);

      const byAuthor = await api('POST', `/api/posts/${groupAnnId}/pin`, { token: teacherToken, body: { pinned: false } });
      assert.equal(byAuthor.status, 200);
      assert.equal(byAuthor.data.pinned, false);

      await api('POST', `/api/posts/${groupAnnId}/pin`, { token: teacherToken, body: { pinned: true } });
      const pinnedList = (await api('GET', '/api/posts?pinned=1', { token: ivanToken })).data.posts;
      assert.ok(pinnedList.length >= 1 && pinnedList.every((p) => p.pinned));
    });

    console.log('\n5. Домашние задания: документы, сдача работ, защита файлов');
    await check('Документы к ДЗ доступны участникам группы, сдачи с файлами проверяет автор ДЗ', async () => {
      const form = new FormData();
      form.append('files', new Blob(['Задание: решить примеры 1-5'], { type: 'text/plain' }), 'ДЗ_математика.txt');
      const up = await api('POST', '/api/upload', { token: teacherToken, form });
      assert.equal(up.status, 201);
      const fileId = up.data.files[0].id;

      const hw = await api('POST', '/api/posts', {
        token: teacherToken,
        body: {
          type: 'homework',
          title: 'ДЗ №1',
          text: 'Скачайте файл и пришлите решение',
          groupId: mathChat.id,
          attachmentIds: [fileId],
        },
      });
      assert.equal(hw.status, 201);
      const hwId = hw.data.post.id;

      const dlOk = await fetch(`${BASE}/api/files/${fileId}?token=${encodeURIComponent(ivanToken)}`);
      assert.equal(dlOk.status, 200);
      assert.equal(await dlOk.text(), 'Задание: решить примеры 1-5');

      assert.equal((await fetch(`${BASE}/api/files/${fileId}?token=${encodeURIComponent(petrToken)}`)).status, 403);
      assert.equal((await fetch(`${BASE}/api/files/${fileId}`)).status, 401);

      const solForm = new FormData();
      solForm.append('files', new Blob(['Ответы: 2, 4, 6'], { type: 'text/plain' }), 'Ответ_Ивана.txt');
      const solUp = await api('POST', '/api/upload', { token: ivanToken, form: solForm });
      const solFileId = solUp.data.files[0].id;

      const reply = await api('POST', `/api/posts/${hwId}/comments`, {
        token: ivanToken,
        body: { text: 'Сдаю ДЗ', attachmentIds: [solFileId], isSubmission: true },
      });
      assert.equal(reply.status, 201);
      const commentId = reply.data.comment.id;
      assert.equal(reply.data.comment.isSubmission, true);

      const gradeByOther = await api('POST', `/api/posts/${hwId}/comments/${commentId}/status`, {
        token: ivanToken,
        body: { status: 'accepted' },
      });
      assert.equal(gradeByOther.status, 403);

      const gradeOk = await api('POST', `/api/posts/${hwId}/comments/${commentId}/status`, {
        token: teacherToken,
        body: { status: 'accepted' },
      });
      assert.equal(gradeOk.status, 200);
      assert.equal(gradeOk.data.post.comments.find((c) => c.id === commentId).status, 'accepted');
    });

    console.log('\n6. WebSocket: доставка только участникам');
    await check('Сообщения группы получают только участники; при добавлении доступ появляется сразу', async () => {
      const ivanInbox = [];
      const petrInbox = [];
      const wsIvan = await openWs(ivanToken, ivanInbox);
      const wsPetr = await openWs(petrToken, petrInbox);
      sockets.push(wsIvan, wsPetr);
      await sleep(200);

      await api('POST', `/api/chats/${mathChat.id}/messages`, { token: teacherToken, body: { text: 'Только для математики' } });
      await waitFor(() => ivanInbox.find((e) => e.type === 'message:new' && e.message.text === 'Только для математики'), 3000, 'ivan WS');
      assert.ok(!petrInbox.some((e) => e.type === 'message:new' && e.message.text === 'Только для математики'));

      await api('POST', `/api/chats/${mathChat.id}/members`, { token: teacherToken, body: { memberIds: [petr.id] } });
      await waitFor(() => petrInbox.find((e) => e.type === 'chats:changed'), 3000, 'petr notified');

      await api('POST', `/api/chats/${mathChat.id}/messages`, { token: teacherToken, body: { text: 'Теперь Пётр в группе' } });
      await waitFor(() => petrInbox.find((e) => e.type === 'message:new' && e.message.text === 'Теперь Пётр в группе'), 3000, 'petr WS after add');
    });

    console.log(`\nВСЕ СЕРВЕРНЫЕ ТЕСТЫ ПРОЙДЕНЫ (${passed})!`);
  } catch (err) {
    console.error('\nТЕСТ ПРОВАЛЕН:', err);
    console.error('Лог сервера:\n', serverLog.slice(-3000));
    process.exitCode = 1;
  } finally {
    for (const ws of sockets) {
      try { ws.close(); } catch {}
    }
    child.kill('SIGTERM');
    await sleep(300);
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    process.exit(process.exitCode || 0);
  }
}

main();
