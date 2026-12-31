# Soloyard in three pictures

One task, "draw a cover for the home page", from the request to the review.

To switch machines between busy and free, open [index.en.html](index.en.html) in a browser (download it first when you are on GitHub). It works offline, does not need Soloyard and never dispatches real work.

## 1. Who dispatches

The general manager coordinates across projects; a project lead looks after one repository. Dispatch from an AI chat connected over MCP, or create the task on the board of the main machine.

![The main machine writes the task into plan.md on GitHub. Machines read it, claim it and push results back.](overview.en.png)

## 2. Which machine starts

Say three machines have an art role and a usable AI tool. The task note says `needs:gpu slots:heavy`: it needs a GPU and room for one more heavy task.

![Machine A has no GPU, machine C is full, machine B can claim the task.](claim.en.png)

When C is free too, both B and C qualify. The first to write its claim into Git starts; the other steps back. When both are busy, the task stays in To Do.

## 3. When it is done

This is a project that uses the merge workflow, AI review, and has a lead and a general manager.

![After the checks the branch is merged into dev and waits for review. The lead accepts it, returns it, or passes it on.](delivery.en.png)

If the cover is merged but has the wrong size, the lead writes down the right size and returns it, and the task goes back to To Do. Choosing a style among several pictures can be left to you.

[Back to the project](../../README.md) · [Security](../../SECURITY.md)
