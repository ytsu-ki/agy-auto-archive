import http from 'node:http';

const DEFAULT_CSRF = 'fake-csrf-token-secret-9f3c7e1a';

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${err.message}`));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

/**
 * Starts a local fake Antigravity Language Server on 127.0.0.1:0.
 * Simulates both ConversationService and LanguageServerService/GetAllCascadeTrajectories.
 */
export async function startFakeLs({
  csrfToken = DEFAULT_CSRF,
  conversations = [],
  childrenByParent = {},
  trajectories = {},
  maxServerPageSize = 100,
  trajectoriesFailure = null,
  silentNoopIds = [],
  notFoundIds = [],
  listDelayMs = 0,
  includeChildrenInRootList = false,
} = {}) {
  let rootOrder = [];
  let allOrder = [];
  const convById = new Map();
  const childMap = new Map();
  let trajectoryMap = new Map();

  let trajFailure = trajectoriesFailure;
  const endpointFailures = new Map();
  let silentNoopIdSet = new Set(silentNoopIds);
  let notFoundIdSet = new Set(notFoundIds);
  let currentListDelayMs = Number.isFinite(listDelayMs) && listDelayMs > 0 ? listDelayMs : 0;
  let includeChildrenInRoot = Boolean(includeChildrenInRootList);
  let getHook = null;
  let serverPageCap = maxServerPageSize;

  const calls = [];
  const listCalls = [];
  const getCalls = [];
  const updateCalls = [];
  const deleteCalls = [];
  const trajectoryCalls = [];

  function setConversations(list) {
    rootOrder = [];
    allOrder = [];
    convById.clear();
    for (const item of list) {
      const copy = clone(item);
      if (!copy.annotations) copy.annotations = {};
      if (!copy.metadata) copy.metadata = {};
      if (!copy.state) copy.state = {};
      convById.set(copy.id, copy);
      allOrder.push(copy.id);
      if (!copy.metadata.parentConversationId) {
        rootOrder.push(copy.id);
      } else {
        const pid = copy.metadata.parentConversationId;
        if (!childMap.has(pid)) childMap.set(pid, []);
        childMap.get(pid).push(copy.id);
      }
    }
  }

  function setChildren(parentId, list) {
    const ids = [];
    for (const item of list) {
      const copy = clone(item);
      if (!copy.annotations) copy.annotations = {};
      if (!copy.metadata) copy.metadata = {};
      if (!copy.state) copy.state = {};
      copy.metadata.parentConversationId = parentId;
      convById.set(copy.id, copy);
      if (!allOrder.includes(copy.id)) allOrder.push(copy.id);
      ids.push(copy.id);
    }
    childMap.set(parentId, ids);
  }

  function setTrajectories(input) {
    trajectoryMap = new Map();
    if (input instanceof Map) {
      for (const [k, v] of input.entries()) {
        trajectoryMap.set(k, clone(v));
      }
    } else if (input && typeof input === 'object') {
      for (const [k, v] of Object.entries(input)) {
        trajectoryMap.set(k, clone(v));
      }
    }
  }

  setConversations(conversations);
  for (const [pid, list] of Object.entries(childrenByParent)) {
    setChildren(pid, list);
  }
  setTrajectories(trajectories);

  function checkConversationHeaders(req, res) {
    const proto = req.headers['connect-protocol-version'];
    if (proto !== '1') {
      sendJson(res, 400, {
        code: 'invalid_argument',
        message: 'Missing or invalid Connect-Protocol-Version header (expected 1)',
      });
      return false;
    }
    const token = req.headers['x-antigravity-csrf-token'];
    if (token !== csrfToken) {
      sendJson(res, 401, {
        code: 'unauthenticated',
        message: `Invalid x-antigravity-csrf-token: received=${String(token)} expected=${csrfToken}`,
      });
      return false;
    }
    return true;
  }

  function checkLanguageServerHeaders(req, res) {
    const token = req.headers['x-codeium-csrf-token'];
    if (token !== csrfToken) {
      sendJson(res, 401, {
        code: 'unauthenticated',
        message: `Invalid x-codeium-csrf-token: received=${String(token)} expected=${csrfToken}`,
      });
      return false;
    }
    return true;
  }

  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    if (req.method !== 'POST') {
      return sendJson(res, 405, { code: 'unimplemented', message: 'POST required' });
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      return sendJson(res, 400, { code: 'invalid_argument', message: err.message });
    }

    const record = {
      path: pathname,
      method: req.method,
      headers: { ...req.headers },
      body: clone(body),
      timestamp: Date.now(),
    };
    calls.push(record);

    const injectedFailure = endpointFailures.get(pathname);
    if (injectedFailure) {
      const status = injectedFailure.status ?? 500;
      const msg = injectedFailure.echoSecret
        ? `${injectedFailure.message || 'Injected failure'} token=${csrfToken}`
        : injectedFailure.message || 'Injected failure';
      return sendJson(res, status, {
        code: status === 401 ? 'unauthenticated' : 'internal',
        message: msg,
      });
    }

    if (pathname === '/product.v1.ConversationService/ListConversations') {
      if (!checkConversationHeaders(req, res)) return;
      listCalls.push(record);

      if (currentListDelayMs > 0) {
        const aborted = await new Promise((resolve) => {
          const timer = setTimeout(() => {
            res.off('close', onClose);
            resolve(false);
          }, currentListDelayMs);
          timer.unref?.();
          function onClose() {
            clearTimeout(timer);
            resolve(true);
          }
          res.once('close', onClose);
        });
        if (aborted || res.destroyed || res.writableEnded) return;
      }

      const includeArchived = body.includeArchived === true;
      const parentId = body.parentConversationId || '';
      const requestedSize = Number.isInteger(body.pageSize) && body.pageSize > 0 ? body.pageSize : 100;
      const effectiveSize = Math.min(requestedSize, serverPageCap);

      let sourceIds;
      if (parentId) {
        sourceIds = childMap.get(parentId) || [];
      } else {
        sourceIds = includeChildrenInRoot ? allOrder : rootOrder;
      }

      const filtered = [];
      for (const id of sourceIds) {
        const conv = convById.get(id);
        if (!conv) continue;
        if (!includeArchived && conv.annotations?.archived === true) continue;
        filtered.push(conv);
      }

      let offset = 0;
      if (typeof body.pageToken === 'string' && body.pageToken.length > 0) {
        const parsed = Number.parseInt(body.pageToken.replace(/^page:/, ''), 10);
        if (!Number.isFinite(parsed) || parsed < 0) {
          return sendJson(res, 400, { code: 'invalid_argument', message: 'Invalid pageToken' });
        }
        offset = parsed;
      }

      const slice = filtered.slice(offset, offset + effectiveSize).map((c) => clone(c));
      const nextOffset = offset + effectiveSize;
      const payload = { conversations: slice };
      if (nextOffset < filtered.length) {
        payload.nextPageToken = `page:${nextOffset}`;
      }
      return sendJson(res, 200, payload);
    }

    if (pathname === '/product.v1.ConversationService/GetConversation') {
      if (!checkConversationHeaders(req, res)) return;
      getCalls.push(record);

      const id = body.conversationId;
      const conv = convById.get(id);
      if (!conv || notFoundIdSet.has(id)) {
        return sendJson(res, 404, {
          code: 'not_found',
          message: `not_found: conversation ${id} not found`,
        });
      }

      if (typeof getHook === 'function') {
        await getHook(conv, { body: clone(body), callIndex: getCalls.length - 1 });
      }

      // Real AGY GetConversation returns the Conversation object directly (unwrapped)
      return sendJson(res, 200, clone(conv));
    }

    if (pathname === '/product.v1.ConversationService/UpdateConversation') {
      if (!checkConversationHeaders(req, res)) return;
      updateCalls.push(record);

      const id = body.conversationId;
      const conv = convById.get(id);
      if (!conv || notFoundIdSet.has(id)) {
        return sendJson(res, 404, {
          code: 'not_found',
          message: `not_found: conversation ${id} not found`,
        });
      }

      if (silentNoopIdSet.has(id)) {
        // Simulate AGY #202328 missing trajectory silent skip: HTTP 200 with archived still false
        const unchanged = clone(conv);
        if (!unchanged.annotations) unchanged.annotations = {};
        unchanged.annotations.archived = false;
        return sendJson(res, 200, unchanged);
      }

      if (body.annotations && typeof body.annotations === 'object') {
        if (!conv.annotations) conv.annotations = {};
        for (const [key, val] of Object.entries(body.annotations)) {
          conv.annotations[key] = clone(val);
        }
      }

      return sendJson(res, 200, clone(conv));
    }

    if (pathname === '/product.v1.ConversationService/DeleteConversation') {
      deleteCalls.push(record);
      return sendJson(res, 500, {
        code: 'permission_denied',
        message: 'FORBIDDEN: DeleteConversation must NEVER be called by auto-archive',
      });
    }

    if (pathname === '/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories') {
      if (!checkLanguageServerHeaders(req, res)) return;
      trajectoryCalls.push(record);

      if (trajFailure) {
        const status = typeof trajFailure === 'number' ? trajFailure : trajFailure.status ?? 500;
        const msg =
          typeof trajFailure === 'object' && trajFailure.echoSecret
            ? `${trajFailure.message || 'Trajectories unavailable'} token=${csrfToken}`
            : (typeof trajFailure === 'object' && trajFailure.message) || 'Trajectories unavailable';
        return sendJson(res, status, { code: 'internal', message: msg });
      }

      const trajectorySummaries = {};
      for (const [id, summary] of trajectoryMap.entries()) {
        trajectorySummaries[id] = clone(summary);
      }
      return sendJson(res, 200, { trajectorySummaries });
    }

    return sendJson(res, 404, { code: 'unimplemented', message: `Unknown RPC endpoint: ${pathname}` });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const addr = server.address();
  const address = `127.0.0.1:${addr.port}`;

  return {
    address,
    port: addr.port,
    url: `http://${address}`,
    csrfToken,
    calls,
    listCalls,
    getCalls,
    updateCalls,
    deleteCalls,
    trajectoryCalls,
    setConversations,
    setChildren,
    setTrajectories,
    setMaxServerPageSize(n) {
      serverPageCap = n;
    },
    setTrajectoriesFailure(failure) {
      trajFailure = failure;
    },
    setEndpointFailure(pathname, failure) {
      if (!failure) {
        endpointFailures.delete(pathname);
      } else {
        endpointFailures.set(pathname, failure);
      }
    },
    setSilentNoopIds(ids = []) {
      silentNoopIdSet = new Set(ids);
    },
    setNotFoundIds(ids = []) {
      notFoundIdSet = new Set(ids);
    },
    setListDelayMs(ms = 0) {
      currentListDelayMs = Number.isFinite(ms) && ms > 0 ? ms : 0;
    },
    setIncludeChildrenInRootList(flag) {
      includeChildrenInRoot = Boolean(flag);
    },
    onGetConversation(fn) {
      getHook = fn;
    },
    getConversationState(id) {
      return clone(convById.get(id));
    },
    mutateConversation(id, fn) {
      const conv = convById.get(id);
      if (!conv) throw new Error(`Conversation ${id} not found`);
      fn(conv);
    },
    resetCallLogs() {
      calls.length = 0;
      listCalls.length = 0;
      getCalls.length = 0;
      updateCalls.length = 0;
      deleteCalls.length = 0;
      trajectoryCalls.length = 0;
    },
    close() {
      server.closeAllConnections?.();
      return new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
