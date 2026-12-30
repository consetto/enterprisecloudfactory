import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { SIGN_OUT } from '../../srv/start-up-checks.ts';
import { SYSTEM_TAG } from '../../srv/systems/connection.ts';
import { UI_POLICY } from '../../srv/ui/static.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const json = (file: string) => JSON.parse(readFileSync(path.join(root, file), 'utf8'));

interface Route {
  source: string;
  destination?: string;
  service?: string;
  target?: string;
  localDir?: string;
  authenticationType?: string;
  csrfProtection?: boolean;
  cacheControl?: string;
}

describe('the application router on BTP (architecture, sections 5.1 and 8.1)', () => {
  const router = json('deploy/router/xs-app.json') as {
    authenticationMethod: string;
    responseHeaders: { name: string; value: string }[];
    routes: Route[];
    logout: Record<string, unknown>;
  };
  const routeFor = (address: string) =>
    router.routes.find((route) => new RegExp(route.source).test(address));

  it('sends the pages with the same policy the backend sends them with', () => {
    const headers = Object.fromEntries(
      router.responseHeaders.map((each) => [each.name, each.value]),
    );
    expect(headers['Content-Security-Policy']).toBe(UI_POLICY);
    expect(headers['X-Content-Type-Options']).toBe('nosniff');
    expect(headers['X-Frame-Options']).toBe('DENY');
    // A page asked for by the name of the application in the repository is answered under the
    // application's own routes, not the router's: they carry the same headers.
    expect(json('app/ecf/webapp/xs-app.json').responseHeaders).toEqual(router.responseHeaders);
  });

  it('lets nobody to the services without a sign-in, and no change without a token against forgery', () => {
    expect(router.authenticationMethod).toBe('route');
    for (const address of [
      '/odata/v4/run/Runs',
      '/odata/v4/admin/Projects',
      '/odata/v4/audit/verify',
    ]) {
      expect(routeFor(address), address).toMatchObject({
        destination: 'ecf-backend',
        authenticationType: 'xsuaa',
        csrfProtection: true,
      });
    }
    // The address of a run only redirects: it changes nothing.
    expect(routeFor('/runs/1b4e28ba-2fa1-41d2-883f-0016d3cca427')).toMatchObject({
      destination: 'ecf-backend',
      authenticationType: 'xsuaa',
    });
  });

  it('has two addresses without a sign-in: the deliveries of the git provider, which carry a signature, and the page for who signed out', () => {
    const open = router.routes.filter((route) => route.authenticationType !== 'xsuaa');
    expect(open).toEqual([
      {
        source: '^/webhooks/github$',
        destination: 'ecf-backend',
        authenticationType: 'none',
        csrfProtection: false,
      },
      // A file of the router itself: it reaches no backend and shows nothing of ECF.
      {
        source: '^/signed-out\\.html$',
        localDir: 'static',
        authenticationType: 'none',
        cacheControl: 'no-cache, no-store, must-revalidate',
      },
    ]);
    expect(routeFor('/webhooks/github/other')).toBeUndefined();
    expect(routeFor('/signed-out.html/other')).toBeUndefined();
    const page = readFileSync(path.join(root, 'deploy/router/static/signed-out.html'), 'utf8');
    // The policy of the pages allows no script in a page, and this one has none.
    expect(page).not.toMatch(/<script|\son[a-z]+=|javascript:/i);
    expect(page).toContain('href="/"');
  });

  it('ends a session only for a request with the token of that session, and says where a person lands then', () => {
    expect(router.logout).toEqual({
      // The address the backend tells the UI.
      logoutEndpoint: SIGN_OUT,
      logoutPage: '/signed-out.html',
      logoutMethod: 'POST',
      csrfProtection: true,
    });
    // The identity service sends a person only to addresses it was told: the page is one.
    const mta = readFileSync(path.join(root, 'mta.yaml'), 'utf8');
    expect(mta).toMatch(/- https:\/\/\$\{ecf-host\}\.\$\{default-domain\}\/signed-out\.html\n/);
    // Neither address is looked for as an application in the HTML5 repository.
    const own = JSON.parse(
      /DIRECT_ROUTING_URI_PATTERNS: '(.*)'/.exec(mta)?.[1] ?? '[]',
    ) as string[];
    expect(own).toEqual(expect.arrayContaining(['sign-out', 'signed-out.html']));
  });

  it('lets no browser keep the page beyond the session, and none use a file without asking', () => {
    // The page a browser kept is shown without a sign-in, and then has nothing to show.
    const none = 'no-cache, no-store, must-revalidate';
    expect(routeFor('/ui/index.html')).toMatchObject({
      target: '/ecfui/index.html$1',
      authenticationType: 'xsuaa',
      cacheControl: none,
    });
    expect(routeFor('/ui/Component-preload.js')?.cacheControl).toBe('no-cache');
    // The same under the application's own routes.
    const own = json('app/ecf/webapp/xs-app.json').routes as Route[];
    const ownFor = (address: string) => own.find((route) => new RegExp(route.source).test(address));
    expect(ownFor('/index.html')).toMatchObject({
      authenticationType: 'xsuaa',
      cacheControl: none,
    });
    expect(ownFor('/manifest.json')).toMatchObject({
      authenticationType: 'xsuaa',
      cacheControl: 'no-cache',
    });
  });

  it('takes the UI from the HTML5 application repository, under the address the backend links to', () => {
    const manifest = json('app/ecf/webapp/manifest.json') as { 'sap.app': { id: string } };
    const name = manifest['sap.app'].id.replaceAll('.', '');
    expect(routeFor('/ui/manifest.json')).toMatchObject({
      service: 'html5-apps-repo-rt',
      target: `/${name}/$1`,
      authenticationType: 'xsuaa',
    });
    // The repository knows files only: the address without a file has to name the page. The router
    // rewrites an address, with its parameters, in this way.
    const fileFor = (address: string) => {
      const route = routeFor(address);
      expect(route, address).toMatchObject({
        service: 'html5-apps-repo-rt',
        authenticationType: 'xsuaa',
      });
      return address.replace(new RegExp(route?.source ?? ''), route?.target ?? '');
    };
    expect(fileFor('/ui/')).toBe(`/${name}/index.html`);
    expect(fileFor('/ui/index.html')).toBe(`/${name}/index.html`);
    expect(fileFor('/ui/?sap-language=EN')).toBe(`/${name}/index.html?sap-language=EN`);
    expect(fileFor('/ui/index.html?a=1')).toBe(`/${name}/index.html?a=1`);
    expect(fileFor('/ui/css/style.css')).toBe(`/${name}/css/style.css`);
    expect(fileFor('/ui/ext/index.html.js')).toBe(`/${name}/ext/index.html.js`);
    // Nothing else reaches the backend: not its health check, not what it serves in development.
    for (const address of ['/health', '/ready', '/', '/odata']) {
      expect(routeFor(address)?.destination, address).toBeUndefined();
    }
  });
});

interface Module {
  name: string;
  type: string;
  path: string;
  parameters?: Record<string, unknown>;
  properties?: Record<string, string>;
  hooks?: { type: string; parameters: { command: string } }[];
  requires?: { name: string }[];
}
interface Resource {
  name: string;
  type: string;
  optional?: boolean;
  parameters?: {
    service?: string;
    path?: string;
    config?: { 'role-collections'?: { name: string; 'role-template-references': string[] }[] };
  };
}

describe('the deployment descriptor for BTP (architecture, section 5.1)', () => {
  const text = readFileSync(path.join(root, 'mta.yaml'), 'utf8');
  const descriptor = parse(text) as { modules: Module[]; resources: Resource[] };
  const module = (name: string) => descriptor.modules.find((each) => each.name === name) as Module;
  const resource = (name: string) =>
    descriptor.resources.find((each) => each.name === name) as Resource;

  it('binds to the backend the services the production profile takes its connections from', () => {
    const requires = json('package.json').cds.requires as Record<
      string,
      { '[production]'?: { vcap?: { name?: string } } }
    >;
    const named = Object.values(requires)
      .map((each) => each['[production]']?.vcap?.name)
      .filter((name): name is string => name !== undefined)
      .sort();
    expect(named).toEqual(['ecf-cloud-alm', 'ecf-github', 'ecf-model']);
    const bound = (module('ecf-srv').requires ?? []).map((each) => each.name);
    for (const name of named) {
      expect(bound, name).toContain(name);
      // Created by the installer, never by the deployment: it holds a secret.
      expect(resource(name).type, name).toBe('org.cloudfoundry.existing-service');
    }
    expect(bound).toEqual(expect.arrayContaining(['ecf-db', 'ecf-auth']));
    // The SAP systems are bound by hand, and a deployment leaves them bound.
    expect(module('ecf-srv').parameters?.['keep-existing']).toEqual({ 'service-bindings': true });
    expect(readFileSync(path.join(root, 'docs/installation-btp.md'), 'utf8')).toContain(
      `-t ${SYSTEM_TAG}`,
    );
  });

  it('runs the backend as production, with two instances, and the database program before it starts', () => {
    const backend = module('ecf-srv');
    expect(backend.properties?.NODE_ENV).toBe('production');
    expect(backend.parameters?.instances).toBeGreaterThanOrEqual(2);
    expect(backend.parameters?.['health-check-http-endpoint']).toBe('/health');
    const [task] = backend.hooks ?? [];
    // Both resolve the packages of the repository from their sources (srv/packages.ts).
    expect(backend.parameters?.command).toBe(
      'node --import ./srv/packages.ts node_modules/@sap/cds/bin/serve.js',
    );
    expect(task).toMatchObject({
      type: 'task',
      parameters: { command: 'node --import ./srv/packages.ts db/deploy.ts' },
    });
    // What it says of itself is configuration, and nothing in it is a secret.
    expect(Object.keys(JSON.parse(backend.properties?.CDS_CONFIG ?? '{}').ecf)).toEqual([
      'publicUrl',
      'cloudAlm',
    ]);
  });

  it('creates a role collection for every role, and no role without one', () => {
    const roles = (json('xs-security.json')['role-templates'] as { name: string }[]).map(
      (each) => each.name,
    );
    const collections = resource('ecf-auth').parameters?.config?.['role-collections'] ?? [];
    const granted = new Set(
      collections.flatMap((each) =>
        each['role-template-references'].map((reference) => reference.replace('$XSAPPNAME.', '')),
      ),
    );
    expect([...granted].sort()).toEqual([...roles].sort());
    // An auditor reads the record and nothing else: the collection carries that one role.
    expect(
      collections.find((each) => each.name.startsWith('ECF Auditor'))?.['role-template-references'],
    ).toEqual(['$XSAPPNAME.Auditor']);
  });

  it('holds no secret, and names none in the example of an installation', () => {
    const example = readFileSync(path.join(root, 'deploy/installation.mtaext.example'), 'utf8');
    for (const file of [text, example]) {
      expect(file).not.toMatch(/clientsecret|privateKey|apiKey|deployKey|password/i);
    }
  });
});

describe('the packages of the repository where the platform builds the backend', () => {
  it('are found from their sources, with no link in node_modules at all', () => {
    // A backend as the build of Cloud Foundry leaves it: its sources, and no link to a package.
    const folder = mkdtempSync(path.join(tmpdir(), 'ecf-packages-'));
    try {
      mkdirSync(path.join(folder, 'srv'));
      mkdirSync(path.join(folder, 'packages/demo/src'), { recursive: true });
      cpSync(path.join(root, 'srv/packages.ts'), path.join(folder, 'srv/packages.ts'));
      writeFileSync(path.join(folder, 'package.json'), '{"type":"module"}');
      writeFileSync(
        path.join(folder, 'packages/demo/package.json'),
        JSON.stringify({
          name: '@ecf/demo',
          type: 'module',
          exports: { '.': './src/index.ts', './data.json': './data.json' },
        }),
      );
      writeFileSync(
        path.join(folder, 'packages/demo/src/index.ts'),
        'export const value: string = "from the sources";',
      );
      writeFileSync(path.join(folder, 'packages/demo/data.json'), '{"a":1}');
      const script =
        "const m = await import('@ecf/demo');" +
        "const d = await import('@ecf/demo/data.json', { with: { type: 'json' } });" +
        'console.log(m.value, d.default.a);';
      const run = (...flags: string[]) =>
        execFileSync(process.execPath, [...flags, '--input-type=module', '-e', script], {
          cwd: folder,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
          .toString()
          .trim();
      expect(run('--import', './srv/packages.ts')).toBe('from the sources 1');
      // Without it the package is not found: that is what the resolver is for.
      expect(() => run()).toThrow(/ERR_MODULE_NOT_FOUND/);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('are all named by what they export, so that the resolver finds each', () => {
    for (const folder of [
      'core',
      'adapter-arc1',
      'adapter-github',
      'template-schema',
      'step-runner',
    ]) {
      const described = json(`packages/${folder}/package.json`) as {
        name: string;
        exports: Record<string, string>;
      };
      expect(described.name).toBe(`@ecf/${folder}`);
      expect(described.exports['.'], folder).toMatch(/^\.\/src\/.+\.ts$/);
    }
  });
});
