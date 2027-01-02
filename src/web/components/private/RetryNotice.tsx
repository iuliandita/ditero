import { Button } from "@/components/ui/button";
import { m } from "../../../paraglide/messages.js";

export function RetryNotice({
	message,
	retry,
}: {
	message: string;
	retry: () => void;
}) {
	return (
		<div role="alert" className="flex flex-col items-start gap-2 p-2 text-sm">
			<p className="text-muted-foreground">{message}</p>
			<Button
				variant="outline"
				size="sm"
				className="min-h-11 md:min-h-8"
				onClick={retry}
			>
				{m.action_retry()}
			</Button>
		</div>
	);
}
