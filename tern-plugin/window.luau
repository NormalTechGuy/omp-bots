-- omp-bots: one button, palette command and shortcut per persistent named
-- agent (the project manager by default).
--
-- Clicking it never starts a second copy and never interrupts a running turn:
--   1. the agent's pane exists          -> show its session and focus it
--   2. it is parked in the deck         -> deal it back and focus it
--   3. it is closed / never launched    -> open an agent block running
--      `omp-bots run --agent <id> --project <p>`; the launcher reopens the
--      saved conversation (or starts the first one) under a fixed session id
--      and refuses to run twice (flock + omp's session lease).
-- After a Tern restart, Tern itself reruns that command with `--restore`.
--
-- Agents and projects come from ~/.config/omp-bots/config.json when this window
-- runs on the machine that hosts them. Elsewhere (the phone, a laptop attached
-- to the host) they come from `agents.luau` beside this file, which
-- `omp-bots tern-plugin DIR` writes into a copy of the plugin, else the `pm`
-- agent; the launcher on the host picks the project.

local HOME = tern.getenv("HOME") or ""
local CONFIG_PATH = tern.getenv("OMP_BOTS_CONFIG") or (tern.getenv("XDG_CONFIG_HOME") or (HOME .. "/.config")) .. "/omp-bots/config.json"
local STATE_ROOT = (tern.getenv("XDG_STATE_HOME") or (HOME .. "/.local/state")) .. "/omp-bots"
local LAUNCHER_LOCAL = HOME .. "/.local/bin/omp-bots"
-- Tern's login shell can start with a system-only PATH. Resolve on the
-- selected host, never against the phone's or another client machine's HOME.
local LAUNCHER_CMD = 'env PATH="$HOME/.local/bin:$PATH" omp-bots'
local LAUNCH_GRACE_S = 20

-- `name` is what Tern shows for the agent (button, palette, toasts): its
-- `tern.label`, else its name. Two agents may share a name (an agent and its
-- trial successor), so the label keeps them apart.
type AgentCfg = {
	id: string,
	name: string,
	keys: { string }?,
	projects: { string },
	defaultProject: string?,
}

local function read_config(): any
	local okRead, text = pcall(tern.fs.read, CONFIG_PATH, 1048576)
	if not okRead then
		return nil
	end
	local okJson, cfg = pcall(tern.json.decode, text)
	return if okJson then cfg else nil
end

-- The agents listed in `agents.luau` (see the top of this file), or none.
local function packaged_agents(): { AgentCfg }
	local list: { AgentCfg } = {}
	local ok, mod = pcall(function()
		return require("./agents")
	end)
	if not ok or type(mod) ~= "table" then
		return list
	end
	for _, a in mod do
		if type(a) == "table" and type(a.id) == "string" and string.match(a.id, "^[a-z][a-z0-9%-]*$") then
			table.insert(list, {
				id = a.id,
				name = if type(a.name) == "string" then a.name else a.id,
				keys = a.keys,
				projects = if type(a.projects) == "table" then a.projects else {},
				defaultProject = a.defaultProject,
			})
		end
	end
	return list
end

local function load_agents(): { AgentCfg }
	local list: { AgentCfg } = {}
	local cfg = read_config()
	if cfg and type(cfg.agents) == "table" then
		for id, a in cfg.agents do
			if not a.archived and type(id) == "string" and string.match(id, "^[a-z][a-z0-9%-]*$") then
				local projects = {}
				for p, _ in (a.projects or {}) do
					table.insert(projects, p)
				end
				table.sort(projects)
				local t = a.tern or {}
				table.insert(list, {
					id = id,
					name = t.label or a.name or id,
					keys = t.keys,
					projects = projects,
					defaultProject = a.defaultProject,
				})
			end
		end
	end
	if not cfg then
		list = packaged_agents()
	end
	if not cfg and #list == 0 then
		list = { { id = "pm", name = "PM", keys = { "ctrl+alt+p" }, projects = {}, defaultProject = nil } }
	end
	table.sort(list, function(x, y)
		return x.id < y.id
	end)
	return list
end

local AGENTS = load_agents()

-- Whether this window's current session runs on this machine (then the
-- launcher, its state and config are readable here).
local function is_local(cx): boolean
	local ok, host = pcall(function()
		return cx.hosts:current()
	end)
	return not ok or host == nil or host.kind == "local"
end

local function can_run_processes(): boolean
	return tern.runtime == nil or tern.runtime.os ~= "ios"
end

local function current_project(cx, a: AgentCfg): string?
	if not is_local(cx) then
		return nil
	end
	local ok, text = pcall(tern.fs.read, STATE_ROOT .. "/" .. a.id .. "/current-project", 4096)
	if ok then
		local p = string.match(text, "^%s*([%w%._%-]+)")
		if p and table.find(a.projects, p) then
			return p
		end
	end
	return a.defaultProject or a.projects[1]
end

local function launch_command(a: AgentCfg, project: string?, extra: string?): string
	local c = LAUNCHER_CMD .. " run --agent " .. a.id
	if project and project:match("^[%w][%w%._%-]*$") then
		c ..= " --project " .. project
	end
	return c .. (extra or "")
end

-- The agent block running this agent (and project, when known). Agent
-- blocks keep the command they were opened with, across Tern restarts too.
local function find_pane(cx, a: AgentCfg, project: string?): any
	local needle = "omp-bots run --agent " .. a.id .. " "
	local best = nil
	for _, blk in cx.agents:list() do
		local cmd = blk.command
		if type(cmd) == "string" and blk.state ~= "exited" and string.find(cmd .. " ", needle, 1, true) then
			local p = string.match(cmd, "%-%-project ([%w%._%-]+)")
			if project == nil or p == nil or p == project then
				if best == nil or p == project then
					best = blk
				end
			end
		end
	end
	return best
end

-- Shared across windows through the plugin's kv file, so two windows (or two
-- quick clicks) do not both open a pane before the first one appears.
local function launching_key(a: AgentCfg, project: string?): string
	return "launching:" .. a.id .. ":" .. (project or "*")
end

local function is_launching(a: AgentCfg, project: string?): boolean
	local t = tern.kv.get(launching_key(a, project))
	return type(t) == "number" and os.time() - t < LAUNCH_GRACE_S
end

local function set_launching(a: AgentCfg, project: string?, on: boolean)
	tern.kv.set(launching_key(a, project), if on then os.time() else nil)
end

local function reveal(cx, pane: number)
	local info = cx.session:pane(pane)
	if info and info.parked then
		local ok, err = cx.layout:unpark(pane)
		if not ok then
			cx:toast("error", "Could not bring the agent back from the deck", err)
			return
		end
	else
		local tab = if info then info.tab else nil
		if tab then
			for _, t in cx.session:tabs() do
				if t.id == tab and t.session ~= nil then
					local cur = cx.sessions:current()
					if cur == nil or cur.id ~= t.session then
						cx.sessions:switch(t.session)
					end
					break
				end
			end
		end
	end
	cx.layout:focus(pane)
end

-- Panes we opened recently, to report a launcher that exits at once.
local recentLaunch: { [number]: { name: string, at: number } } = {}

local function launch(cx, a: AgentCfg, project: string?, extra: string?)
	set_launching(a, project, true)
	local ok, paneOrErr = pcall(function()
		-- Tern requires a first prompt. `/bot-ready` is the omp-bots extension's
		-- local command: no model turn, it just notes which conversation opened.
		return cx.agents:start({ prompt = "/bot-ready", cwd = "~", command = launch_command(a, project, extra), how = "tab" })
	end)
	if not ok then
		set_launching(a, project, false)
		cx:toast("error", "Could not open " .. a.name, tostring(paneOrErr))
		return
	end
	recentLaunch[paneOrErr] = { name = a.name, at = os.time() }
end

local state: { [string]: { status: string, project: string? } } = {}

local function rescan(cx)
	for _, a in AGENTS do
		local p = current_project(cx, a)
		local blk = find_pane(cx, a, p)
		local status = if blk then blk.state else "off"
		local prev = state[a.id]
		if prev == nil or prev.status ~= status or prev.project ~= p then
			state[a.id] = { status = status, project = p }
			tern.chrome.refresh()
		end
		if blk then
			set_launching(a, p, false)
		end
	end
end

local function open(cx, a: AgentCfg, project: string?)
	local p = project or current_project(cx, a)
	local blk = find_pane(cx, a, p)
	if blk then
		set_launching(a, p, false)
		reveal(cx, blk.pane)
		return
	end
	if is_launching(a, p) then
		cx:toast("info", a.name .. " is starting", "Its pane opens in a moment.")
		return
	end
	if not (is_local(cx) and can_run_processes() and tern.fs.exists(LAUNCHER_LOCAL)) then
		launch(cx, a, p, nil)
		return
	end
	-- On the host: make sure it is not already running outside Tern (a plain
	-- terminal, another Tern on this machine) before opening a pane.
	set_launching(a, p, true)
	local argv = { LAUNCHER_LOCAL, "status", "--agent", a.id, "--json" }
	if p then
		table.insert(argv, "--project")
		table.insert(argv, p)
	end
	tern.process.run(argv, { timeout_ms = 8000 }, function(res, cx2)
		if cx2 == nil then
			return
		end
		local again = find_pane(cx2, a, p)
		if again then
			set_launching(a, p, false)
			reveal(cx2, again.pane)
			return
		end
		if res.status ~= 0 then
			set_launching(a, p, false)
			cx2:toast("error", a.name .. " cannot start", (res.stderr ~= "" and res.stderr) or res.stdout)
			return
		end
		local okJson, st = pcall(tern.json.decode, res.stdout)
		if okJson and st and (st.running or st.sessionLeased) then
			set_launching(a, p, false)
			cx2:toast(
				"error",
				a.name .. " is already running outside this Tern window",
				"Only one copy may run per project. Close the other one (session " .. tostring(st.sessionId) .. "), then click again."
			)
			return
		end
		launch(cx2, a, p, nil)
	end)
end

local function new_conversation(cx, a: AgentCfg)
	local p = current_project(cx, a)
	local blk = find_pane(cx, a, p)
	if blk == nil then
		if is_launching(a, p) then
			cx:toast("info", a.name .. " is starting", "Try again once it is open.")
			return
		end
		launch(cx, a, p, " --new")
		return
	end
	reveal(cx, blk.pane)
	if blk.state ~= "idle" then
		cx:toast("info", a.name .. " is busy", "Nothing was interrupted. Start the new conversation once it is idle.")
		return
	end
	local ok, err = pcall(function()
		cx.agents:ask(blk.pane, "/new")
	end)
	if ok then
		cx:toast("success", "New conversation with " .. a.name, "The previous one is kept: `omp-bots sessions` lists it and /resume reopens it.")
	else
		cx:toast("error", "Could not start a new conversation", tostring(err))
	end
end

local function switch_project(cx, a: AgentCfg)
	if not is_local(cx) or #a.projects == 0 then
		cx:toast("info", "No projects to choose from here", "Projects are configured on the host in " .. CONFIG_PATH)
		return
	end
	local cur = current_project(cx, a)
	local items = {}
	for _, p in a.projects do
		table.insert(items, { label = p, current = p == cur, icon = "folder" })
	end
	cx:pick({ items = items, placeholder = "Project for " .. a.name, icon = "folder", action = "open" }):next(function(item, err, cx2)
		if item == nil or cx2 == nil then
			return
		end
		local project = item.label
		tern.process.run({ LAUNCHER_LOCAL, "use", project, "--agent", a.id }, { timeout_ms = 5000 }, function(res, cx3)
			if cx3 == nil then
				return
			end
			if res.status ~= 0 then
				cx3:toast("error", "Could not switch project", res.stderr)
				return
			end
			open(cx3, a, project)
			rescan(cx3)
		end)
	end)
end

local STATUS_TEXT = {
	off = { mark = " ○", tone = "muted", text = "not running" },
	idle = { mark = "", tone = nil, text = "idle" },
	working = { mark = " ●", tone = "accent", text = "working" },
	waiting_input = { mark = " ?", tone = "warn", text = "waiting for you" },
}

for _, a in AGENTS do
	tern.command({
		id = "open-" .. a.id,
		title = "Open " .. a.name,
		icon = "brain",
		keys = a.keys,
		run = function(cx)
			open(cx, a, nil)
		end,
	})
	tern.command({
		id = "new-" .. a.id,
		title = a.name .. ": new conversation",
		icon = "plus",
		run = function(cx)
			new_conversation(cx, a)
		end,
	})
	tern.command({
		id = "switch-" .. a.id,
		title = a.name .. ": switch project…",
		icon = "folder",
		available = function(_cx)
			return #a.projects > 1
		end,
		run = function(cx)
			switch_project(cx, a)
		end,
	})

	tern.chrome.widget(a.id, {
		name = a.name,
		description = "Opens " .. a.name .. " and shows whether it is working",
		icon = "brain",
		render = function(_pane)
			local s = state[a.id] or { status = "off", project = nil }
			local look = STATUS_TEXT[s.status] or STATUS_TEXT.off
			return {
				text = a.name .. look.mark,
				tone = look.tone,
				command = "plugin.omp-bots.open-" .. a.id,
				card = {
					{ label = a.name, text = look.text },
					{ label = "Project", text = s.project or "chosen on the host" },
					{
						id = "actions",
						text = "",
						actions = {
							{ id = "open", label = "Open" },
							{ id = "new", label = "New conversation" },
							{ id = "switch", label = "Switch project" },
						},
					},
				},
			}
		end,
	})
end

local function agent_by_id(id: string): AgentCfg?
	for _, a in AGENTS do
		if a.id == id then
			return a
		end
	end
	return nil
end

tern.command({
	id = "manage",
	title = "Manage bots",
	icon = "brain",
	run = function(cx)
		if not cx:new_block("omp-bots.manager", {}, "tab") then
			cx:toast("error", "Bot Manager unavailable", "Install or reload omp-bots on the connected host.")
		end
	end,
})
tern.chrome.widget("bot-manager-panel", {
	name = "Bots",
	description = "Create, edit and open bots on the connected host",
	icon = "brain",
	render = function()
		return { text = "Bots", command = "plugin.omp-bots.manage" }
	end,
})

-- The host block routes the tap to the window that sent it, including iOS.
-- Never use a local project pointer or a packaged catalog for a remote host.
tern.route.link(function(link, cx)
	local id = string.match(link.url, "^omp%-bots://launch/([a-z][a-z0-9%-]*)$")
	if not id then return nil end
	local a = { id = id, name = id, projects = {} }
	if is_local(cx) then
		for _, item in load_agents() do
			if item.id == id then a = item; break end
		end
	end
	open(cx, a, nil)
	return { handled = true }
end)

tern.on("widget_action", function(ev, cx)
	local id = string.match(ev.widget, "([^/]+)$") or ev.widget
	local a = agent_by_id(id)
	if a == nil then
		return false
	end
	if ev.act == "open" then
		open(cx, a, nil)
	elseif ev.act == "new" then
		new_conversation(cx, a)
	elseif ev.act == "switch" then
		switch_project(cx, a)
	end
	return true
end)

-- A closed pane can still be listed for a moment, so look again shortly after.
local function rescan_soon()
	tern.timer(1500, function(cx)
		if cx then
			rescan(cx)
		end
	end)
end

tern.on("window_start", function(cx)
	rescan(cx)
end)
tern.on("agent_state", function(_ev, cx)
	rescan(cx)
end)
tern.on("pane_closed", function(_ev, cx)
	rescan(cx)
	rescan_soon()
end)
tern.on("agent_finished", function(ev, cx)
	local launched = recentLaunch[ev.pane]
	if launched then
		recentLaunch[ev.pane] = nil
		if ev.result == "exited" and os.time() - launched.at < LAUNCH_GRACE_S then
			cx:toast("error", launched.name .. " stopped right after starting", "Its pane shows why (for example: already running elsewhere, broker down, project missing).")
		end
	end
	rescan(cx)
	rescan_soon()
end)

-- window_start does not run again after a plugin reload; read the state now.
rescan_soon()
