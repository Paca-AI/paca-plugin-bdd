import {
	type APIRequestContext,
	expect,
	type Page,
	test,
} from "@playwright/test";
import {
	API_URL,
	addProjectMember,
	authRequest,
	BASE_URL,
	cleanupProjectsByPrefix,
	cleanupUsersByPrefix,
	createProject,
	createUserWithPassword,
	newRunId,
	projectRoleIdByName,
	RESTRICTED_PASSWORD,
	signIn,
} from "../../tests/helpers/e2e-api";
import {
	countPluginRows,
	createTask,
	openMcp,
	pluginUrl,
} from "../../tests/helpers/plugin";

const PLUGIN_ID = "com.paca.bdd";
const PREFIX = "E2E_BDD_";
const RUN_ID = newRunId();

const listUrl = (projectId: string, taskId: string) =>
	pluginUrl(PLUGIN_ID, `/projects/${projectId}/tasks/${taskId}/bdd-scenarios`);

async function seed(request: APIRequestContext, name: string) {
	await authRequest(request);
	const projectId = await createProject(request, `${PREFIX}${name}_${RUN_ID}`);
	const task = await createTask(request, projectId, `${PREFIX}task`);
	return { projectId, taskId: task.id };
}

async function createScenario(
	request: APIRequestContext,
	projectId: string,
	taskId: string,
	title: string,
): Promise<string> {
	const response = await request.post(listUrl(projectId, taskId), {
		// biome-ignore lint/suspicious/noThenProperty: a BDD scenario's "then" clause
		data: { title, given: "a user", when: "they act", then: "it works" },
	});
	expect(response.status(), await response.text()).toBe(201);
	return (await response.json()).data.id;
}

function openTask(page: Page, projectId: string, taskId: string) {
	return page.goto(`${BASE_URL}/projects/${projectId}/tasks/${taskId}`);
}

test.describe("BDD plugin", () => {
	test.afterAll(async ({ request }) => {
		await cleanupProjectsByPrefix(request, PREFIX);
		await cleanupUsersByPrefix(request, PREFIX);
	});

	test("adds, edits and deletes a scenario on a task", async ({
		page,
		request,
	}) => {
		const { projectId, taskId } = await seed(request, "ui");
		await signIn(page);
		await openTask(page, projectId, taskId);
		await expect(page.getByText("No BDD scenarios yet")).toBeVisible();

		await page.getByRole("button", { name: "Add scenario" }).click();
		const create = page.getByRole("button", { name: "Create scenario" });
		await expect(create).toBeDisabled();
		await page.getByRole("textbox", { name: "Scenario title" }).fill("Sign in");
		await page.getByRole("textbox", { name: "Given" }).fill("an account");
		await page.getByRole("textbox", { name: "When" }).fill("the form is sent");
		await page.getByRole("textbox", { name: "Then" }).fill("home opens");
		await create.click();

		const card = page.getByTestId("bdd-scenario-card");
		await expect(card).toContainText("Sign in");
		await card.getByRole("button", { name: "Expand scenario" }).click();
		const then = card.getByRole("textbox", { name: "Then" });
		await then.fill("the dashboard opens");
		const saved = page.waitForResponse(
			(r) => r.request().method() === "PATCH" && r.ok(),
		);
		await then.blur();
		await saved;

		await page.reload();
		await card.getByRole("button", { name: "Expand scenario" }).click();
		await expect(card.getByRole("textbox", { name: "Then" })).toHaveValue(
			"the dashboard opens",
		);

		await card.getByRole("button", { name: "Delete scenario" }).click();
		await expect(page.getByText("No BDD scenarios yet")).toBeVisible();
	});

	test("a project viewer can read scenarios but not change them", async ({
		page,
		request,
		playwright,
	}) => {
		const { projectId, taskId } = await seed(request, "viewer");
		const id = await createScenario(request, projectId, taskId, "Read only");
		const username = `${PREFIX}viewer_${RUN_ID}`;
		const userId = await createUserWithPassword(request, playwright, {
			username,
			fullName: "BDD Viewer",
		});
		await addProjectMember(request, projectId, userId, [
			await projectRoleIdByName(request, projectId, "Viewer"),
		]);

		await signIn(page, username, RESTRICTED_PASSWORD);
		await openTask(page, projectId, taskId);
		await expect(page.getByTestId("bdd-scenario-card")).toContainText(
			"Read only",
		);
		await expect(
			page.getByRole("button", { name: "Add scenario" }),
		).toHaveCount(0);
		await expect(
			page.getByRole("button", { name: "Delete scenario" }),
		).toHaveCount(0);

		const url = `${listUrl(projectId, taskId)}/${id}`;
		expect((await page.request.get(url)).status()).toBe(200);
		const patched = await page.request.patch(url, { data: { title: "No" } });
		expect(patched.status()).toBe(403);
		expect((await page.request.delete(url)).status()).toBe(403);
	});

	test("refuses anonymous callers, other projects and empty titles", async ({
		request,
		playwright,
	}) => {
		const owner = await seed(request, "owner");
		const other = await seed(request, "other");
		const id = await createScenario(
			request,
			owner.projectId,
			owner.taskId,
			"Private",
		);

		const anonymous = await playwright.request.newContext();
		try {
			const read = await anonymous.get(listUrl(owner.projectId, owner.taskId));
			expect([401, 403]).toContain(read.status());
		} finally {
			await anonymous.dispose();
		}

		const foreign = `${listUrl(other.projectId, other.taskId)}/${id}`;
		expect((await request.get(foreign)).status()).toBe(404);
		expect((await request.delete(foreign)).status()).toBe(404);

		const empty = await request.post(listUrl(owner.projectId, owner.taskId), {
			data: { title: "" },
		});
		expect(empty.status()).toBe(400);
	});

	test("deleting a task removes its scenarios", async ({ request }) => {
		const { projectId, taskId } = await seed(request, "cleanup");
		await createScenario(request, projectId, taskId, "Short lived");
		expect(countPluginRows(PLUGIN_ID, "bdd_scenarios", taskId)).toBe(1);

		const deleted = await request.delete(
			`${API_URL}/projects/${projectId}/tasks/${taskId}`,
		);
		expect(deleted.ok(), await deleted.text()).toBeTruthy();

		await expect
			.poll(() => countPluginRows(PLUGIN_ID, "bdd_scenarios", taskId), {
				timeout: 15_000,
			})
			.toBe(0);
	});

	test("the MCP tools create and list scenarios", async ({ request }) => {
		const { projectId, taskId } = await seed(request, "mcp");
		const mcp = await openMcp(request, `${PREFIX}key_${RUN_ID}`);
		try {
			expect(await mcp.toolNames()).toContain("bdd_create_scenario");
			const created = await mcp.callTool("bdd_create_scenario", {
				projectId,
				taskId,
				title: "From an agent",
			});
			expect(created.isError, JSON.stringify(created)).toBeFalsy();
			const listed = await mcp.callTool("bdd_list_scenarios", {
				projectId,
				taskId,
			});
			expect(JSON.stringify(listed)).toContain("From an agent");
		} finally {
			await mcp.close();
		}
	});
});
