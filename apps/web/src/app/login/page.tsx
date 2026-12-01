"use client";

import { Mail, ShieldCheck } from "lucide-react";
import * as React from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

export default function LoginPage() {
  return (
    <main className="bg-background flex min-h-screen items-center justify-center p-4">
      <Card className="w-full max-w-md">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <ShieldCheck className="text-primary size-5" />
            Email One-Time Code Required
          </CardTitle>
          <CardDescription>
            Password sign-in is disabled across PLATFORM.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3 text-sm text-muted-foreground">
          <p className="flex items-start gap-2">
            <Mail className="mt-0.5 size-4 shrink-0" />
            <span>
              Open the PLATFORM dashboard or desktop app and request an 8-digit sign-in code sent to your invited email address.
            </span>
          </p>
        </CardContent>
      </Card>
    </main>
  );
}
