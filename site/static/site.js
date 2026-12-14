/* global document */
(() => {
    // Leave the native links and their readable command lines intact without JS.
    const commands = document.querySelector(".home-intro .profile nav");
    if (commands) {
        commands.setAttribute("aria-label", "常用命令与项目链接");
        for (const link of commands.querySelectorAll("a")) {
            const line = link.textContent;
            const marker = line.indexOf(" #");
            if (!line.startsWith("devshell ") || marker < 0) continue;

            const comment = document.createElement("span");
            comment.className = "command-comment";
            comment.textContent = line.slice(marker + 1);
            link.replaceChildren(line.slice(0, marker + 1), comment);
        }
    }

    // Only stack self-contained choices. Comparison matrices keep scrolling.
    const choices = new Set([
        "客户端 / 场景",
        "场景 / 客户端",
        "Scenario / Client",
        "模式",
        "方式",
    ]);
    for (const table of document.querySelectorAll(".article-body table")) {
        const headers = table.tHead?.rows[0]?.cells;
        if (headers?.length !== 3) continue;
        if (table.querySelector("[colspan], [rowspan]")) continue;

        const labels = Array.from(headers, (cell) => cell.textContent.trim());
        if (!choices.has(labels[0])) continue;
        for (const cell of table.querySelectorAll("tbody td + td")) {
            cell.dataset.label = labels[cell.cellIndex];
        }
        table.classList.add("choice-table");
    }
})();
