const { readFile } = require("node:fs/promises");
const { createPrivateKey, sign } = require("node:crypto");
const { AppError } = require("./errors");
const { validateGitHub } = require("./config");
const { readJson } = require("./http-json");

function createJwt(appId, privateKey, now = Date.now()) {
    const seconds = Math.floor(now / 1000);
    const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const payload = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iss: String(appId), iat: seconds - 60, exp: seconds + 540 })}`;
    return `${payload}.${sign("RSA-SHA256", Buffer.from(payload), privateKey).toString("base64url")}`;
}

function githubError(status, rateLimited = false) {
    const messages = {
        401: "GitHub отклонил авторизацию App. Проверьте ID и приватный ключ.",
        403: "GitHub запретил действие. Проверьте права Contents/Pull requests GitHub App и правила репозитория.",
        404: "GitHub не нашёл репозиторий или ветку. Проверьте установку App и настройки базы.",
        409: "GitHub сообщил о конфликте. Проверьте базовую ветку и состояние репозитория.",
        422: "GitHub отклонил создание ветки: конфликт имени, правила репозитория или неверный ref."
    };
    const error = new AppError(502, rateLimited || status === 429 ? "github_rate_limit" : `github_${status}`,
        rateLimited || status === 429 ? "Достигнут лимит GitHub API. Повторите позже." : messages[status] || "GitHub временно недоступен. Повторите запрос позже.");
    error.upstreamStatus = status;
    return error;
}

class GitHubClient {
    constructor(config, { fetchFn = fetch, now = Date.now, timeoutMs = 15_000, tokens = new Map() } = {}) {
        this.config = config;
        this.fetchFn = fetchFn;
        this.now = now;
        this.timeoutMs = timeoutMs;
        this.tokens = tokens;
    }

    async request(route, { method = "GET", token, body, maxBytes = 1_000_000 } = {}) {
        let response;
        try {
            response = await this.fetchFn(`https://api.github.com${route}`, {
                method,
                redirect: "error",
                signal: AbortSignal.timeout(this.timeoutMs),
                headers: {
                    Accept: "application/vnd.github+json",
                    "Content-Type": "application/json",
                    "X-GitHub-Api-Version": "2026-03-10",
                    "User-Agent": "task-manager-github-app",
                    Authorization: `Bearer ${token}`
                },
                body: body === undefined ? undefined : JSON.stringify(body)
            });
            if (!response.ok) {
                await response.body?.cancel();
                throw githubError(response.status, response.headers.get("x-ratelimit-remaining") === "0");
            }
            return await readJson(response.body, maxBytes);
        } catch (error) {
            if (error.upstreamStatus || error instanceof AppError) throw error;
            throw new AppError(502, "github_unavailable", "Не удалось получить ответ GitHub. Проверьте сеть и повторите запрос.");
        }
    }

    async installationToken(scope = "write") {
        validateGitHub(this.config);
        if (scope !== "discovery" && !this.config.repositoryId && !this.config.repo) {
            throw new AppError(400, "repository_context", "Для записи сначала выберите проверенный проект.");
        }
        const permissions = scope === "discovery" || scope === "read" ? { contents: "read" } : scope === "pulls"
            ? { contents: "read", pull_requests: "write" } : { contents: "write" };
        const repositories = scope === "discovery" ? {} : this.config.repositoryId ? { repository_ids: [this.config.repositoryId] } : { repositories: [this.config.repo] };
        const cacheKey = JSON.stringify([this.config.installationId, permissions, repositories]);
        const cached = this.tokens.get(cacheKey);
        if (cached && cached.expiresAt > this.now() + 60_000) return cached.value;
        let key;
        try {
            key = createPrivateKey(await readFile(this.config.privateKeyPath));
            if (key.asymmetricKeyType !== "rsa") throw new Error("RSA required");
        } catch {
            throw new AppError(503, "github_key", "Не удалось прочитать RSA-ключ GitHub App. Проверьте GITHUB_PRIVATE_KEY_PATH и права файла.");
        }
        const result = await this.request(`/app/installations/${this.config.installationId}/access_tokens`, {
            method: "POST",
            token: createJwt(this.config.appId, key, this.now()),
            body: { ...repositories, permissions }
        });
        const expiresAt = Date.parse(result.expires_at);
        if (typeof result.token !== "string" || !result.token || !(expiresAt > this.now() + 60_000)) {
            throw new AppError(502, "github_token", "GitHub вернул некорректный installation token.");
        }
        this.tokens.set(cacheKey, { value: result.token, expiresAt });
        return result.token;
    }

    async api(route, options = {}, scope = "write") {
        try {
            return await this.request(route, { ...options, token: await this.installationToken(scope) });
        } catch (error) {
            if (error.upstreamStatus !== 401) throw error;
            this.tokens.clear();
            return this.request(route, { ...options, token: await this.installationToken(scope) });
        }
    }

    forRepository(project) {
        return new GitHubClient({
            ...this.config,
            installationId: String(project.installationId), repositoryId: project.repositoryId,
            owner: project.owner, repo: project.name, baseBranch: project.baseBranch
        }, { fetchFn: this.fetchFn, now: this.now, timeoutMs: this.timeoutMs, tokens: this.tokens });
    }

    async listRepositories() {
        const repositories = [];
        for (let page = 1; page <= 100; page++) {
            const result = await this.api(`/installation/repositories?per_page=100&page=${page}`, {}, "discovery");
            if (!Array.isArray(result.repositories)) throw new AppError(502, "github_catalog", "GitHub вернул некорректный список репозиториев.");
            repositories.push(...result.repositories);
            if (repositories.length >= result.total_count || result.repositories.length < 100) return repositories;
        }
        throw new AppError(502, "github_catalog_limit", "Слишком большой каталог репозиториев. Ограничьте доступ установки GitHub App.");
    }

    async listBranches() {
        const branches = [];
        for (let page = 1; page <= 100; page++) {
            const result = await this.api(`${this.repoPath}/branches?per_page=100&page=${page}`, {}, "discovery");
            if (!Array.isArray(result)) throw new AppError(502, "github_branches", "GitHub вернул некорректный список веток.");
            branches.push(...result.map((branch) => branch.name));
            if (result.length < 100) return branches;
        }
        throw new AppError(502, "github_branch_limit", "Слишком много веток для выбора. Укажите базовую ветку вручную.");
    }

    get repoPath() {
        return `/repos/${encodeURIComponent(this.config.owner)}/${encodeURIComponent(this.config.repo)}`;
    }

    async getRef(branch, scope = "write") {
        try {
            const result = await this.api(`${this.repoPath}/git/ref/heads/${encodeURIComponent(branch)}`, {}, scope);
            if (result.ref !== `refs/heads/${branch}` || !/^[a-f\d]{40}$/i.test(result.object?.sha)) {
                throw new AppError(502, "github_ref", "GitHub вернул некорректную ссылку на ветку.");
            }
            return result.object.sha;
        } catch (error) {
            if (error.upstreamStatus === 404) return null;
            throw error;
        }
    }

    async baseSha() {
        const sha = await this.getRef(this.config.baseBranch);
        if (!sha) throw githubError(404);
        return sha;
    }

    async readFilesAtCommit(directory, names, commit) {
        const validSha = (value) => typeof value === "string" && /^[a-f\d]{40}$/i.test(value);
        const invalidGitData = () => new AppError(502, "github_file", "GitHub вернул неполное дерево или содержимое файла.");
        const missing = () => new AppError(409, "test_files_missing", "Добавьте каталог учебного примера в ветку карточки.");
        const readTree = async (sha) => {
            if (!validSha(sha)) throw invalidGitData();
            const result = await this.api(`${this.repoPath}/git/trees/${sha}`, {}, "read");
            if (result?.sha !== sha || result.truncated !== false || !Array.isArray(result.tree)) throw invalidGitData();
            return result.tree;
        };
        const revision = await this.api(`${this.repoPath}/git/commits/${encodeURIComponent(commit)}`, {}, "read");
        if (revision?.sha !== commit) throw invalidGitData();
        let tree = await readTree(revision.tree?.sha);
        for (const segment of directory.split("/")) {
            const entry = tree.find((item) => item.path === segment);
            if (!entry || entry.type !== "tree" || entry.mode !== "040000") throw missing();
            tree = await readTree(entry.sha);
        }
        const files = names.map((name) => {
            const entry = tree.find((item) => item.path === name);
            if (!entry) throw missing();
            if (entry.type !== "blob" || !["100644", "100755"].includes(entry.mode) || !validSha(entry.sha) ||
                !Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > 24_576) {
                throw new AppError(409, "test_file", "В каталоге учебного проекта нужны обычные файлы.");
            }
            return entry;
        });
        return Promise.all(files.map(async (entry) => {
            const result = await this.api(`${this.repoPath}/git/blobs/${entry.sha}`, { maxBytes: 49_152 }, "read");
            if (result?.sha !== entry.sha || result.encoding !== "base64" || typeof result.content !== "string") throw invalidGitData();
            const bytes = Buffer.from(result.content, "base64");
            if (bytes.length !== entry.size) throw invalidGitData();
            return bytes.toString("utf8");
        }));
    }

    async commitFileOnBranch({ branch, parent, path, content, message }) {
        const result = await this.api("/graphql", { method: "POST", body: {
            query: "mutation($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid } } }",
            variables: { input: {
                branch: { repositoryNameWithOwner: `${this.config.owner}/${this.config.repo}`, branchName: branch },
                expectedHeadOid: parent,
                message: { headline: message },
                fileChanges: { additions: [{ path, contents: Buffer.from(content).toString("base64") }] }
            } }
        } });
        const oid = result?.data?.createCommitOnBranch?.commit?.oid;
        if (!/^[a-f\d]{40}$/i.test(oid || "")) {
            if (result?.errors?.length && await this.getRef(branch, "read") === parent) {
                throw new AppError(502, "github_test_commit", "GitHub отклонил запись тестов. Проверьте права GitHub App и правила ветки.");
            }
            throw new AppError(502, "github_test_commit_unknown", "GitHub не подтвердил результат записи тестов.");
        }
        return oid;
    }

    async isTestProposalCommit(commit, parent, message) {
        const result = await this.api(`${this.repoPath}/git/commits/${encodeURIComponent(commit)}`, {}, "read");
        return result?.sha === commit && result.message === message &&
            result.parents?.length === 1 && result.parents[0].sha === parent;
    }

    async createBranch(name, sha) {
        const result = await this.api(`${this.repoPath}/git/refs`, { method: "POST", body: { ref: `refs/heads/${name}`, sha } });
        if (result.ref !== `refs/heads/${name}` || result.object?.sha !== sha) {
            throw new AppError(502, "github_ref", "GitHub не подтвердил создание ожидаемой ветки.");
        }
    }

    async findOpenPullRequest(head, base) {
        const query = new URLSearchParams({ state: "open", head: `${this.config.owner}:${head}`, base, per_page: "100" });
        const result = await this.api(`${this.repoPath}/pulls?${query}`, {}, "pulls");
        if (!Array.isArray(result)) throw new AppError(502, "github_pull_requests", "GitHub вернул некорректный список запросов на слияние.");
        const match = result.find((item) => item?.state === "open" && item.head?.ref === head && item.base?.ref === base &&
            Number.isSafeInteger(item.number) && item.number > 0 && typeof item.html_url === "string" && item.html_url.startsWith("https://github.com/"));
        return match ? { number: match.number, url: match.html_url } : null;
    }

    async createPullRequest({ head, base, title, body }) {
        const result = await this.api(`${this.repoPath}/pulls`, { method: "POST", body: { head, base, title: title.slice(0, 256), body } }, "pulls");
        if (!Number.isSafeInteger(result.number) || result.number < 1 || typeof result.html_url !== "string" || !result.html_url.startsWith("https://github.com/")) {
            throw new AppError(502, "github_pull_request", "GitHub не подтвердил создание запроса на слияние.");
        }
        return { number: result.number, url: result.html_url };
    }

    async getPullRequest(number) {
        const result = await this.api(`${this.repoPath}/pulls/${number}`, {}, "pulls");
        if (result.number !== number || !["open", "closed"].includes(result.state) || typeof result.draft !== "boolean" ||
            !/^[a-f\d]{40}$/i.test(result.head?.sha || "")) {
            throw new AppError(502, "github_pull_request", "GitHub вернул некорректное состояние Pull Request.");
        }
        return { number, state: result.state, draft: result.draft, headSha: result.head.sha, head: result.head.ref, base: result.base?.ref || "", title: String(result.title || "").slice(0, 300) };
    }

    async listPullRequestFiles(number) {
        const result = await this.api(`${this.repoPath}/pulls/${number}/files?per_page=100&page=1`, { maxBytes: 2_000_000 }, "pulls");
        if (!Array.isArray(result)) throw new AppError(502, "github_pull_request_files", "GitHub вернул некорректный список файлов PR.");
        return result;
    }

    async submitPullRequestReview(number, { commitId, body, comments }) {
        const result = await this.api(`${this.repoPath}/pulls/${number}/reviews`, {
            method: "POST", body: { commit_id: commitId, body, event: "COMMENT", comments }
        }, "pulls");
        if (!Number.isSafeInteger(result.id) || result.id < 1 || typeof result.html_url !== "string" || !result.html_url.startsWith("https://github.com/")) {
            throw new AppError(502, "github_review", "GitHub не подтвердил публикацию результата review.");
        }
        return { id: result.id, url: result.html_url };
    }

    async findPullRequestReview(number, headSha, marker) {
        for (let page = 1; page <= 100; page++) {
            const reviews = await this.api(`${this.repoPath}/pulls/${number}/reviews?per_page=100&page=${page}`, {}, "pulls");
            if (!Array.isArray(reviews)) throw new AppError(502, "github_review", "GitHub вернул некорректный список review.");
            const review = reviews.find((item) => item?.commit_id === headSha && item.state === "COMMENTED" &&
                typeof item.body === "string" && item.body.includes(marker) && Number.isSafeInteger(item.id) &&
                item.id > 0 && typeof item.html_url === "string" && item.html_url.startsWith("https://github.com/"));
            if (review) return { id: review.id, url: review.html_url, body: review.body };
            if (reviews.length < 100) return null;
        }
        throw new AppError(502, "github_review_limit", "Не удалось проверить все опубликованные review. Повторите позже.");
    }

    branchUrl(name) {
        return `https://github.com/${this.config.owner}/${this.config.repo}/tree/${encodeURIComponent(name)}`;
    }
}

module.exports = { GitHubClient, createJwt };
