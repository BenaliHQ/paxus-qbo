const CLIENT_SLUG_RE = /^[a-z0-9][a-z0-9-_]*$/i;

function validateClientSlug(client) {
  if (client === null || client === undefined) return null;
  if (!CLIENT_SLUG_RE.test(client)) {
    throw new Error(
      `Invalid client slug "${client}". Use only letters, numbers, hyphens, and underscores.`
    );
  }
  return client;
}

function parseCliArgs(argv) {
  const args = [];
  let client = null;
  let sandbox = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--client') {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) {
        throw new Error('--client requires a client slug.');
      }
      client = validateClientSlug(argv[++i]);
    } else if (arg === '--sandbox') {
      sandbox = true;
    } else if (arg === '--production') {
      sandbox = false;
    } else {
      args.push(arg);
    }
  }

  return { client, sandbox, args };
}

function extractClientArgs(argv) {
  const { client, args } = parseCliArgs(argv);
  return { client, args };
}

async function fetchClasses(tokens, apiBase) {
  const sql = 'SELECT Id, Name, Active FROM Class MAXRESULTS 1000';
  const url = `${apiBase}/v3/company/${tokens.realm_id}/query?query=${encodeURIComponent(sql)}`;
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${tokens.access_token}`,
      Accept: 'application/json',
    },
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Class lookup failed (${res.status}): ${text}`);
  }
  const data = await res.json();
  return data.QueryResponse?.Class || [];
}

function validateLineClasses(lines, classes) {
  const issues = [];
  const byId = new Map(classes.map(qboClass => [String(qboClass.Id), qboClass]));

  for (const line of lines) {
    if (line.class_id === null || line.class_id === undefined || line.class_id === '') continue;
    const id = String(line.class_id);
    const qboClass = byId.get(id);
    if (!qboClass) {
      issues.push(`CLASS NOT FOUND [${id}]`);
      continue;
    }

    line._resolvedClass = { id, name: qboClass.Name, active: qboClass.Active !== false };
    if (qboClass.Active === false) {
      issues.push(`CLASS INACTIVE [${id}]: ${qboClass.Name}`);
    }
    if (line.class_name_expected && qboClass.Name !== line.class_name_expected) {
      issues.push(
        `CLASS MISMATCH [${id}]: expected "${line.class_name_expected}", got "${qboClass.Name}"`
      );
    }
  }

  return issues;
}

module.exports = {
  CLIENT_SLUG_RE,
  validateClientSlug,
  parseCliArgs,
  extractClientArgs,
  fetchClasses,
  validateLineClasses,
};
