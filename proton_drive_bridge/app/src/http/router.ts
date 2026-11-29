export interface RequestContext {
    request: Request;
    url: URL;
    params: Record<string, string>;
}

export type Handler = (context: RequestContext) => Promise<Response> | Response;

interface Route {
    method: string;
    pattern: RegExp;
    keys: string[];
    handler: Handler;
}

export type RouteMatch = { kind: 'found'; handler: Handler; params: Record<string, string> } | { kind: 'method_not_allowed' } | { kind: 'not_found' };

/** Minimal path router with `:param` segments, independent of the HTTP server. */
export class Router {
    private readonly routes: Route[] = [];

    add(method: string, pattern: string, handler: Handler): this {
        const keys: string[] = [];
        const source = pattern
            .split('/')
            .map((segment) => {
                if (segment.startsWith(':')) {
                    keys.push(segment.slice(1));
                    return '([^/]+)';
                }
                return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            })
            .join('/');
        this.routes.push({ method: method.toUpperCase(), pattern: new RegExp(`^${source}/?$`), keys, handler });
        return this;
    }

    match(method: string, pathname: string): RouteMatch {
        let pathMatched = false;
        for (const route of this.routes) {
            const match = route.pattern.exec(pathname);
            if (!match) {
                continue;
            }
            pathMatched = true;
            if (route.method !== method.toUpperCase()) {
                continue;
            }
            const params: Record<string, string> = {};
            route.keys.forEach((key, index) => {
                params[key] = decodeURIComponent(match[index + 1]);
            });
            return { kind: 'found', handler: route.handler, params };
        }
        return pathMatched ? { kind: 'method_not_allowed' } : { kind: 'not_found' };
    }
}
