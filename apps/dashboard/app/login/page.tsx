import { ActionForm } from "@/components/action-form";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { loginAction } from "../actions";

export default async function LoginPage(props: { searchParams: Promise<{ next?: string }> }) {
  const { next } = await props.searchParams;
  return (
    <div className="mx-auto mt-16 max-w-md">
      <Card>
        <CardHeader>
          <CardTitle>Sign in to PulseHook</CardTitle>
          <CardDescription>
            Use an operator key or a customer API key (phk_…). It is kept in an encrypted, httpOnly cookie — never in
            the browser&apos;s JavaScript.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <ActionForm action={loginAction} submitLabel="Sign in" className="space-y-4">
            <input type="hidden" name="next" value={next ?? "/"} />
            <div className="w-full space-y-2">
              <Label htmlFor="apiKey">API key</Label>
              <Input id="apiKey" name="apiKey" type="password" autoComplete="off" required />
            </div>
          </ActionForm>
        </CardContent>
      </Card>
    </div>
  );
}
