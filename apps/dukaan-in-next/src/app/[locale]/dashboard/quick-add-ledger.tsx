"use client";

import { useForm } from "react-hook-form";
import * as z from "zod";
import { zodResolver } from "@hookform/resolvers/zod";
import { useState, useTransition } from "react";
import { collection, serverTimestamp, doc, getDoc, writeBatch, increment } from "firebase/firestore";
import { Bot, CheckCircle2, Loader2 } from "lucide-react";

import { useFirestore, FirestorePermissionError, errorEmitter } from "@/firebase";
import { useToast } from "@/hooks/use-toast";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Form, FormControl, FormField, FormItem, FormMessage } from "@/components/ui/form";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

const formSchema = z.object({
  query: z.string().min(3, "Please enter a transaction, e.g., '98... Ravi 500 udhaar'"),
});

type FormValues = z.infer<typeof formSchema>;

interface ParsedPreview {
  phone?: string;
  customer_name: string;
  amount: number;
  items: string;
  type: "credit" | "payment";
  confidence_score: number;
}

interface QuickAddLedgerProps {
  shopId: string;
  onEntryAdded: () => void;
}

export default function QuickAddLedger({ shopId, onEntryAdded }: QuickAddLedgerProps) {
  const { toast } = useToast();
  const [isPending, startTransition] = useTransition();
  const [preview, setPreview] = useState<ParsedPreview | null>(null);
  const [previewPhone, setPreviewPhone] = useState("");
  const firestore = useFirestore();

  const form = useForm<FormValues>({
    resolver: zodResolver(formSchema),
    defaultValues: { query: "" },
  });

  const onSubmit = (values: FormValues) => {
    startTransition(async () => {
      try {
        // 1. Parse the natural language query into a preview for human confirmation
        const parseResponse = await fetch('/api/parse-transaction', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ query: values.query }),
        });

        if (!parseResponse.ok) {
          throw new Error('Failed to parse transaction');
        }

        const parsed = (await parseResponse.json()) as ParsedPreview;

        if (parsed.confidence_score < 0.7) {
          toast({
            title: "Low Confidence",
            description: "The parser wasn't sure about that. Please try rephrasing or add the entry manually.",
            variant: "destructive",
          });
          return;
        }

        setPreview(parsed);
        setPreviewPhone(parsed.phone ?? "");
      } catch (error: any) {
        toast({
          title: "Parse Error",
          description: error?.message || "Failed to parse Hinglish khata entry.",
          variant: "destructive",
        });
      }
    });
  };

  const handleConfirmPreview = () => {
    if (!preview) return;
    startTransition(async () => {
      try {
        const effectivePhone = previewPhone.replace(/\D/g, "").slice(-10) || preview.phone;
        if (!effectivePhone && preview.customer_name.toLowerCase() === 'customer') {
          toast({
            title: "Customer Not Found",
            description: "Please include the customer's name or 10-digit phone number.",
            variant: "destructive",
          });
          return;
        }

        const batch = writeBatch(firestore);
        const customersCollection = collection(firestore, "shops", shopId, "customers");
        const customerRef = doc(
          customersCollection,
          effectivePhone || preview.customer_name.toLowerCase().replace(/ /g, '-'),
        );
        const customerDoc = await getDoc(customerRef);

        const udhaarAmount = preview.type === 'credit' ? preview.amount : -preview.amount;

        if (!customerDoc.exists()) {
          if (!effectivePhone) {
            toast({
              title: "Phone Number Required",
              description: `To create a new customer '${preview.customer_name}', please enter their 10-digit phone number.`,
              variant: "destructive",
            });
            return;
          }
          batch.set(customerRef, {
            phone: effectivePhone,
            name: preview.customer_name,
            shop_id: shopId,
            totalUdhaar: udhaarAmount,
            total_spent: preview.amount,
            visit_count: 1,
            status: 'new',
            first_visit: serverTimestamp(),
            last_visit: serverTimestamp(),
            lastPaymentDate: preview.type === 'payment' ? serverTimestamp() : null,
            created_at: serverTimestamp(),
            updated_at: serverTimestamp(),
            reminderCount: 0,
          });
        } else {
          const updatedCustomerData: Record<string, unknown> = {
            totalUdhaar: increment(udhaarAmount),
            total_spent: increment(preview.amount),
            visit_count: increment(1),
            last_visit: serverTimestamp(),
            updated_at: serverTimestamp(),
          };

          if (preview.type === 'payment') {
            updatedCustomerData.lastPaymentDate = serverTimestamp();
            updatedCustomerData.reminderCount = 0;
          }

          batch.update(customerRef, updatedCustomerData);
        }

        const ledgerCollection = collection(firestore, "shops", shopId, "ledger");
        const newLedgerRef = doc(ledgerCollection);
        batch.set(newLedgerRef, {
          id: newLedgerRef.id,
          shop_id: shopId,
          customerPhone: effectivePhone || customerDoc.data()?.phone,
          customerName: preview.customer_name,
          amount: preview.amount,
          item: preview.items,
          type: preview.type,
          createdAt: serverTimestamp(),
          source: 'app-ai',
        });

        await batch.commit();

        toast({
          title: "Khata Entry Confirmed & Saved!",
          description: `Transaction for ${preview.customer_name} for ₹${preview.amount} has been recorded.`,
        });

        setPreview(null);
        setPreviewPhone("");
        form.reset();
        onEntryAdded();
      } catch (error: any) {
        console.error("Error with AI ledger add: ", error);
        if (error.code) {
          const permissionError = new FirestorePermissionError({
            path: `shops/${shopId}/ (batched AI write)`,
            operation: 'write',
            requestResourceData: { preview },
          });
          errorEmitter.emit('permission-error', permissionError);
        }
        toast({
          title: "Error",
          description: error.message || "Failed to add ledger entry. Please try again.",
          variant: "destructive",
        });
      }
    });
  };

  return (
    <Card className="mb-6 bg-gradient-to-br from-primary/10 via-card to-primary/5 border-primary/20">
        <CardHeader>
            <CardTitle className="flex items-center gap-2">
                <Bot className="text-primary"/>
                Quick Add with AI
            </CardTitle>
            <CardDescription>
                Type a transaction in plain English or Hinglish. Try &quot;9876543210 Ravi 150 udhaar&quot; or &quot;Sunita paid 500&quot;.
            </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
            <Form {...form}>
                <form onSubmit={form.handleSubmit(onSubmit)} className="flex items-start gap-2">
                    <FormField
                      control={form.control}
                      name="query"
                      render={({ field }) => (
                        <FormItem className="flex-1">
                          <FormControl>
                            <Input placeholder="Enter transaction..." {...field} disabled={isPending} />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                    <Button type="submit" disabled={isPending}>
                        {isPending ? <Loader2 className="animate-spin" /> : "Preview"}
                    </Button>
                </form>
            </Form>

            {preview && (
              <div className="rounded-xl border border-primary/30 bg-background/80 p-4 space-y-3">
                <div className="flex items-center justify-between text-sm font-semibold">
                  <span>Confirm Parsed Khata Entry</span>
                  <span className="text-xs text-muted-foreground">
                    Confidence: {Math.round(preview.confidence_score * 100)}%
                  </span>
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
                  <div><span className="text-muted-foreground">Customer:</span> <strong>{preview.customer_name}</strong></div>
                  <div><span className="text-muted-foreground">Amount:</span> <strong>₹{preview.amount}</strong></div>
                  <div><span className="text-muted-foreground">Items:</span> <strong>{preview.items}</strong></div>
                  <div><span className="text-muted-foreground">Type:</span> <strong className="uppercase">{preview.type}</strong></div>
                </div>
                <div className="flex items-center gap-2">
                  <Input
                    value={previewPhone}
                    onChange={(e) => setPreviewPhone(e.target.value)}
                    placeholder="10-digit customer phone"
                    className="max-w-xs"
                  />
                  <Button type="button" size="sm" onClick={handleConfirmPreview} disabled={isPending}>
                    <CheckCircle2 className="mr-1.5 h-4 w-4" />
                    Confirm &amp; Save
                  </Button>
                  <Button type="button" variant="outline" size="sm" onClick={() => setPreview(null)}>
                    Cancel
                  </Button>
                </div>
              </div>
            )}
        </CardContent>
    </Card>
  );
}
