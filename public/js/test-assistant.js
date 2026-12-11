function setupTestAssistant({ byId, api }) {
    const dialog = byId("testAssistantDialog");
    const form = byId("testAssistantForm");
    const status = byId("testAssistantStatus");
    const preview = byId("testAssistantPreview");
    const diff = byId("testAssistantDiff");
    const output = byId("testAssistantOutput");
    const source = byId("testAssistantSource");
    const cases = byId("testAssistantCases");
    const generate = byId("generateTests");
    const apply = byId("applyTests");
    const discard = byId("discardTests");
    const commit = byId("testAssistantCommit");
    const checkLabels = { passed: "Проверка пройдена.", failed: "Проверка завершилась с ошибкой.", timeout: "Истекло время проверки." };
    let active;

    function render(state) {
        generate.disabled = state.busy || Boolean(state.proposal) || !source.checked || !cases.checked;
        source.disabled = cases.disabled = state.busy || Boolean(state.proposal);
        preview.hidden = !state.proposal;
        apply.disabled = state.busy || state.proposal?.check.status !== "passed";
        discard.disabled = state.busy || !state.proposal || state.proposal.applyUncertain;
        apply.textContent = state.proposal?.applyUncertain ? "Повторить подтверждение" : "Записать в ветку";
    }

    function post(state, operation, body) {
        return api(`/api/tasks/${encodeURIComponent(state.task.id)}/test-assistant/${operation}`, {
            method: "POST", body: JSON.stringify({ projectId: state.task.projectId, ...body })
        });
    }

    function showCommit(result) {
        status.textContent = "Изменения записаны в ветку карточки.";
        if (result?.url?.startsWith("https://github.com/")) {
            commit.href = result.url;
            commit.hidden = false;
        }
    }

    function showProposal(state, result) {
        if (result?.commit) {
            showCommit(result.commit);
            return;
        }
        state.proposal = result;
        if (!result) {
            status.textContent = "";
            return;
        }
        status.textContent = result.applyUncertain
            ? "GitHub мог записать изменения. Повторите подтверждение, чтобы проверить результат."
            : `${checkLabels[result.check.status]} Ветка ${result.branch}, коммит ${result.head.slice(0, 12)}.`;
        diff.textContent = result.diff;
        output.textContent = result.check.output || "Команда не вернула текста.";
    }

    async function open(task) {
        const state = { task, busy: true, proposal: null };
        active = state;
        status.textContent = "Загружаем предложение…";
        commit.hidden = true;
        source.checked = cases.checked = true;
        render(state);
        dialog.showModal();
        try {
            const query = new URLSearchParams({ projectId: task.projectId });
            const { proposal } = await api(`/api/tasks/${encodeURIComponent(task.id)}/test-assistant/proposal?${query}`);
            if (state === active) showProposal(state, proposal);
        } catch (error) {
            if (state === active) status.textContent = error.message;
        } finally {
            state.busy = false;
            if (state === active) render(state);
        }
    }

    byId("closeTestAssistant").addEventListener("click", () => dialog.close());
    dialog.addEventListener("close", () => { active = null; });
    source.addEventListener("change", () => { if (active) render(active); });
    cases.addEventListener("change", () => { if (active) render(active); });
    form.addEventListener("submit", async (event) => {
        event.preventDefault();
        const state = active;
        if (!state || generate.disabled) return;
        state.busy = true;
        commit.hidden = true;
        status.textContent = "Готовим сценарии и запускаем проверку…";
        render(state);
        try {
            const result = await post(state, "preview", { files: [source.value, cases.value] });
            if (state !== active) return;
            showProposal(state, result);
        } catch (error) {
            if (state === active) status.textContent = error.message;
        } finally {
            state.busy = false;
            if (state === active) render(state);
        }
    });

    async function decide(action) {
        const state = active;
        const button = action === "apply" ? apply : discard;
        if (!state || button.disabled) return;
        state.busy = true;
        status.textContent = action === "apply" ? "Записываем изменения в ветку…" : "Отклоняем предложение…";
        render(state);
        try {
            const result = await post(state, "decide", { id: state.proposal.id, action });
            if (state !== active) return;
            state.proposal = null;
            if (result.commit) showCommit(result.commit);
            else status.textContent = "Предложение отклонено.";
        } catch (error) {
            if (state === active) {
                status.textContent = error.message;
                if (["test_branch_changed", "test_proposal_missing"].includes(error.code)) state.proposal = null;
                if (error.code === "test_commit_unknown") state.proposal.applyUncertain = true;
            }
        } finally {
            state.busy = false;
            if (state === active) render(state);
        }
    }
    apply.addEventListener("click", () => decide("apply"));
    discard.addEventListener("click", () => decide("discard"));
    return open;
}
