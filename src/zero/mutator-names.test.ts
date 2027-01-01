import { expect, it } from "vitest";
import { mutators } from "./mutators.ts";

// Devices may hold unsent edits made with these names. The server refuses an
// unknown name and the edit is gone, so keep an alias when renaming one.
const RELEASED = `
accountSetup.apply
comment.add
comment.delete
comment.edit
dashboard.create
dashboard.delete
dashboard.reorder
dashboard.update
focus.logSession
focus.startInterval
folder.create
folder.delete
folder.update
habit.log
habit.unlog
invite.revoke
label.create
label.delete
label.update
list.create
list.delete
list.update
membership.leave
membership.remove
membership.setRole
privateHabit.log
privateHabit.unlog
privateList.create
privateList.delete
privateList.update
privateTask.complete
privateTask.create
privateTask.delete
privateTask.move
privateTask.skipOccurrence
privateTask.update
reminder.ack
task.assign
task.complete
task.create
task.delete
task.move
task.skipOccurrence
task.unassign
task.update
taskLabel.set
template.delete
template.instantiateContent
template.instantiateList
template.instantiateTask
template.save
userPref.set
view.create
view.delete
view.reorder
view.update
workspace.create
`;

it("still accepts every released mutator", () => {
	const names = Object.entries(mutators).flatMap(([group, members]) =>
		Object.keys(members as object).map((name) => `${group}.${name}`),
	);
	expect(names).toEqual(expect.arrayContaining(RELEASED.trim().split("\n")));
});
