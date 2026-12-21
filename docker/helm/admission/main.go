// Evaluate rendered CEL offline against the JSON objects sent by the builders.
package main

import (
	"encoding/json"
	"fmt"
	"os"

	"github.com/google/cel-go/cel"
)

type suite struct {
	Conditions  []struct{ Expression string }
	Validations []struct{ Expression, Message string }
	Cases       []struct {
		Name        string
		Variables   map[string]any
		Allow, Skip bool
		Reason      string
	}
}

func check(err error) {
	if err != nil {
		panic(err)
	}
}

func integers(v any) any {
	switch x := v.(type) {
	case json.Number:
		i, err := x.Int64()
		check(err)
		return i
	case map[string]any:
		for k, item := range x {
			x[k] = integers(item)
		}
	case []any:
		for i, item := range x {
			x[i] = integers(item)
		}
	}
	return v
}

func main() {
	var suites []suite
	dec := json.NewDecoder(os.Stdin)
	dec.UseNumber()
	check(dec.Decode(&suites))
	env, err := cel.NewEnv(cel.Variable("object", cel.DynType), cel.Variable("oldObject", cel.DynType), cel.Variable("request", cel.DynType), cel.Variable("params", cel.DynType))
	check(err)
	for _, s := range suites {
		programs := []cel.Program{}
		for _, v := range s.Validations {
			ast, issues := env.Compile(v.Expression)
			check(issues.Err())
			p, err := env.Program(ast)
			check(err)
			programs = append(programs, p)
		}
		for _, c := range s.Cases {
			integers(c.Variables)
			matched := true
			for _, condition := range s.Conditions {
				ast, issues := env.Compile(condition.Expression)
				check(issues.Err())
				program, err := env.Program(ast)
				check(err)
				result, _, err := program.Eval(c.Variables)
				check(err)
				matched = matched && result.Value() == true
			}
			if matched == c.Skip {
				panic("unexpected policy selection: " + c.Name)
			}
			if !matched {
				continue
			}
			denied := false
			for i, p := range programs {
				result, _, err := p.Eval(c.Variables)
				if err != nil || result.Value() != true {
					if c.Allow {
						panic(fmt.Sprintf("%s failed %s: %v", c.Name, s.Validations[i].Message, err))
					}
					if err == nil && (c.Reason == "" || c.Reason == s.Validations[i].Message) {
						denied = true
					}
				}
			}
			if !c.Allow && !denied {
				panic("expected explicit denial: " + c.Name)
			}
		}
		fmt.Printf("Passed %d cases against %d validations\n", len(s.Cases), len(programs))
	}
}
