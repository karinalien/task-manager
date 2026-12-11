const { randomUUID } = require("node:crypto");
const { readFile } = require("node:fs/promises");
const path = require("node:path");
const { AppError } = require("./errors");
const { taskTypes } = require("./task-draft");
const { selectedFiles, demoDir, demoRepositoryDir, validateCases, testDiff, runTestProposal } = require("./test-proposal");

const lifetimeMs = 30 * 60_000;
const [sourcePath, casesPath] = selectedFiles;
const casesName = "average.cases.json";
const branchPrefixes = [...Object.values(taskTypes), "chore"];
const unknownCommit = () => new AppError(409, "test_commit_unknown", "GitHub мог записать тесты. Повторите подтверждение, чтобы проверить результат.");

class TestAssistant {
    constructor(tasks, projects, generate) {
        this.tasks = tasks;
        this.projects = projects;
        this.generate = generate;
        this.proposals = new Map();
        this.busy = new Map();
    }

    scope(taskId, projectId) {
        const task = this.tasks.findActive(taskId);
        if (!projectId || task.projectId !== projectId) throw new AppError(404, "test_task", "Карточка не найдена в этом проекте.");
        const project = this.projects.find(projectId);
        if (project.archived || task.state !== "branch_created" || !task.branch ||
            task.branch === task.baseBranch || task.branch === project.baseBranch ||
            !branchPrefixes.some((prefix) => task.branch.startsWith(`${prefix}/`))) {
            throw new AppError(409, "test_branch", "Для генерации тестов нужна отдельная ветка карточки в активном проекте.");
        }
        return { task, project };
    }

    async lock(taskId, action) {
        if (this.busy.has(taskId)) throw new AppError(409, "test_busy", "Дождитесь завершения операции с тестами.");
        const request = Promise.resolve().then(action);
        this.busy.set(taskId, request);
        try { return await request; } finally { this.busy.delete(taskId); }
    }

    view({ id, head, branch, diff, check, applyUncertain, commit }) {
        return { id, head, branch, diff, check, applyUncertain, commit };
    }

    async current(taskId, projectId) {
        this.scope(taskId, projectId);
        await this.busy.get(taskId)?.catch(() => {});
        const { task } = this.scope(taskId, projectId);
        const proposal = this.proposals.get(taskId);
        if (!proposal || proposal.projectId !== projectId || proposal.branch !== task.branch || proposal.expiresAt <= Date.now()) return null;
        return this.view(proposal);
    }

    async preview(taskId, { projectId, files }) {
        const { task } = this.scope(taskId, projectId);
        if (!Array.isArray(files) || files.length !== selectedFiles.length || !selectedFiles.every((file) => files.includes(file))) {
            throw new AppError(400, "test_paths", "Выберите исходник и файл тестов учебной функции.");
        }
        return this.lock(taskId, async () => {
            const now = Date.now();
            for (const [id, proposal] of this.proposals) {
                if (proposal.expiresAt <= now && !this.busy.has(id)) this.proposals.delete(id);
            }
            if (this.proposals.size >= 100 && !this.proposals.has(taskId)) {
                throw new AppError(429, "test_limit", "Открыто слишком много предложений. Отклоните старое или повторите позже.");
            }
            if (this.proposals.get(taskId)?.applyUncertain) throw unknownCommit();
            const github = await this.projects.context(projectId, task);
            const head = await github.getRef(task.branch, "read");
            if (!head) throw new AppError(409, "test_branch", "Ветка карточки отсутствует на GitHub.");
            const [[source, previous, checker], [bundledSource, bundledChecker]] = await Promise.all([
                github.readFilesAtCommit(demoRepositoryDir, ["average.cjs", casesName, "check.cjs"], head),
                Promise.all(["average.cjs", "check.cjs"].map((file) => readFile(path.join(demoDir, file), "utf8")))
            ]);
            if (source !== bundledSource || checker !== bundledChecker) {
                throw new AppError(409, "test_source", "Исходник или команда тестов отличаются от учебной версии. Выберите ветку со штатным примером.");
            }
            let parsed;
            try { parsed = JSON.parse(previous); } catch {
                throw new AppError(409, "test_cases", "В ветке некорректный JSON учебных тестов.");
            }
            const existing = validateCases(parsed);
            const result = await this.generate("", { testProposal: {
                task: { title: task.title, description: task.description },
                source: { path: sourcePath, code: source },
                existing
            } });
            const generated = validateCases(result, { min: 1, max: 6, status: 502 });
            const known = new Set(existing.map(({ values }) => JSON.stringify(values)));
            const newCases = generated.filter(({ values }) => {
                const key = JSON.stringify(values);
                if (known.has(key)) return false;
                known.add(key);
                return true;
            });
            if (!newCases.length || existing.length + newCases.length > 24) {
                throw new AppError(409, "test_cases", "Нужны новые сценарии. В файле допускается не более 24 тестов.");
            }
            const content = JSON.stringify({ cases: [...existing, ...newCases] }, null, 4) + "\n";
            const check = await runTestProposal(content);
            const proposal = { id: randomUUID(), projectId, branch: task.branch, head, content, diff: testDiff(previous, content),
                check, expiresAt: Date.now() + lifetimeMs };
            this.proposals.set(taskId, proposal);
            return this.view(proposal);
        });
    }

    async decide(taskId, { projectId, id, action }) {
        return this.lock(taskId, async () => {
            const { task } = this.scope(taskId, projectId);
            const proposal = this.proposals.get(taskId);
            if (!proposal || proposal.id !== id || proposal.projectId !== projectId || proposal.expiresAt <= Date.now()) {
                throw new AppError(409, "test_proposal_missing", "Предложение устарело. Сгенерируйте тесты снова.");
            }
            if (action === "discard") {
                if (proposal.commit) throw new AppError(409, "test_already_applied", "Тесты уже записаны в ветку.");
                if (proposal.applyUncertain) throw unknownCommit();
                this.proposals.delete(taskId);
                return { discarded: true };
            }
            if (action !== "apply") throw new AppError(400, "test_action", "Выберите применить или отклонить.");
            if (proposal.commit) return { commit: proposal.commit };
            if (proposal.check.status !== "passed" || task.branch !== proposal.branch) {
                throw new AppError(409, "test_not_verified", "Тесты можно применить после успешной проверки в этой ветке.");
            }
            return this.tasks.serial(async () => {
                const current = this.scope(taskId, projectId).task;
                if (current.branch !== proposal.branch) throw new AppError(409, "test_branch_changed", "Ветка карточки изменилась.");
                const github = await this.projects.context(projectId, current);
                const message = `Add suggested tests (Task Manager ${id})`;
                const head = await github.getRef(proposal.branch, "read");
                let oid;
                if (head === proposal.head) {
                    try {
                        oid = await github.commitFileOnBranch({
                            branch: proposal.branch, parent: proposal.head, path: casesPath, content: proposal.content, message
                        });
                    } catch (error) {
                        if (!proposal.applyUncertain && (error.code === "github_test_commit" || [401, 403, 422].includes(error.upstreamStatus))) throw error;
                        proposal.applyUncertain = true;
                        throw unknownCommit();
                    }
                } else if (head && await github.isTestProposalCommit(head, proposal.head, message) &&
                    (await github.readFilesAtCommit(demoRepositoryDir, [casesName], head))[0] === proposal.content) {
                    oid = head;
                } else {
                    if (proposal.applyUncertain) throw new AppError(409, "test_commit_unknown", "Ветка изменилась после попытки записи. Проверьте её историю на GitHub.");
                    this.proposals.delete(taskId);
                    throw new AppError(409, "test_branch_changed", "В ветке появился новый коммит. Сгенерируйте и проверьте тесты повторно.");
                }
                proposal.applyUncertain = false;
                proposal.commit = { oid, url: `https://github.com/${this.projects.find(projectId).fullName}/commit/${oid}` };
                return { commit: proposal.commit };
            });
        });
    }
}

module.exports = { TestAssistant };
